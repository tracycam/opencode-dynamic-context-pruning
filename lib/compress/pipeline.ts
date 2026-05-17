import type { Logger } from "../logger";
import { assignMessageRefs } from "../message-ids";
import { isIgnoredUserMessage } from "../messages/query";
import type { CompressionBlock, PruneMessagesState, SessionState, WithParts } from "../state";
import { compactPruneMessagesState, enforceBudgets } from "../state";
import { ensureSessionInitialized } from "../state";
import { loadSessionState, saveSessionState } from "../state/persistence";
import { loadPruneMessagesState } from "../state/utils";
import { deduplicate, purgeErrors } from "../strategies";
import { getCurrentParams } from "../token-utils";
import { sendCompressNotification } from "../ui/notification";
import { buildSearchContext, fetchSessionMessages } from "./search";
import { applyPendingCompressionDurations } from "./timing";
import type { SearchContext, ToolContext } from "./types";

interface RunContext {
	ask(input: {
		permission: string;
		patterns: string[];
		always: string[];
		metadata: Record<string, unknown>;
	}): Promise<void>;
	metadata(input: { title: string }): void;
	sessionID: string;
}

export interface NotificationEntry {
	blockId: number;
	runId: number;
	summary: string;
	summaryTokens: number;
}

export interface PreparedSession {
	rawMessages: WithParts[];
	searchContext: SearchContext;
}

interface PlannedCompression {
	selection: {
		requiredBlockIds: number[];
	};
}

export interface PersistCompressionBudgetOptions {
	draftBlocks?: CompressionBlock[];
	consumedBlocksByDraftBlockId?: Map<number, Map<number, CompressionBlock>>;
	budgetsValidated?: boolean;
}

export class RebaseConflict extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RebaseConflict";
	}
}

function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function createDraftMessagesState(
	messagesState: PruneMessagesState,
): PruneMessagesState {
	return {
		...messagesState,
		blocksById: new Map(messagesState.blocksById),
		byMessageId: new Map(messagesState.byMessageId),
		activeBlockIds: new Set(messagesState.activeBlockIds),
		activeByAnchorMessageId: new Map(messagesState.activeByAnchorMessageId),
	};
}

function createDraftSessionState(state: SessionState): SessionState {
	return {
		...state,
		prune: {
			...state.prune,
			messages: createDraftMessagesState(state.prune.messages),
		},
		stats: { ...state.stats },
	};
}

function commitDraftSessionState(state: SessionState, draftState: SessionState): void {
	state.prune.messages = draftState.prune.messages;
	state.stats.pruneTokenCounter = draftState.stats.pruneTokenCounter;
	state.stats.totalPruneTokens = draftState.stats.totalPruneTokens;
}

function enforceCompressionBudgets(
	compactedMessages: PruneMessagesState,
	budgetOptions: PersistCompressionBudgetOptions,
): void {
	const draftBlocks = budgetOptions.draftBlocks ?? [];
	if (draftBlocks.length === 0) {
		enforceBudgets(compactedMessages);
		return;
	}

	for (const draftBlock of draftBlocks) {
		enforceBudgets(compactedMessages, {
			draftBlock: compactedMessages.blocksById.get(draftBlock.blockId) ?? draftBlock,
			consumedBlocks: budgetOptions.consumedBlocksByDraftBlockId?.get(
				draftBlock.blockId,
			),
		});
	}
}

export function runCompressionStateTransaction<T>(
	state: SessionState,
	logger: Logger,
	applyDraft: (draftState: SessionState) => T,
	budgetOptions: PersistCompressionBudgetOptions = {},
): T {
	const draftState = createDraftSessionState(state);

	try {
		const result = applyDraft(draftState);
		const compactedMessages = compactPruneMessagesState(draftState.prune.messages);
		enforceCompressionBudgets(compactedMessages, budgetOptions);
		budgetOptions.budgetsValidated = true;
		commitDraftSessionState(state, draftState);
		return result;
	} catch (error) {
		void logger.warn("Compression state transaction rejected; discarded draft state", {
			error: getErrorMessage(error),
		});
		throw error;
	}
}

export async function prepareSession(
	ctx: ToolContext,
	toolCtx: RunContext,
	title: string,
): Promise<PreparedSession> {
	if (ctx.state.manualMode && ctx.state.manualMode !== "compress-pending") {
		throw new Error(
			"Manual mode: compress blocked. Do not retry until `<compress triggered manually>` appears in user context.",
		);
	}

	await toolCtx.ask({
		permission: "compress",
		patterns: ["*"],
		always: ["*"],
		metadata: {},
	});

	toolCtx.metadata({ title });

	const rawMessages = await fetchSessionMessages(ctx.client, toolCtx.sessionID);

	await ensureSessionInitialized(
		ctx.client,
		ctx.state,
		toolCtx.sessionID,
		ctx.logger,
		rawMessages,
		ctx.config.manualMode.enabled,
	);

	assignMessageRefs(ctx.state, rawMessages);

	deduplicate(ctx.state, ctx.logger, ctx.config, rawMessages);
	purgeErrors(ctx.state, ctx.logger, ctx.config, rawMessages);

	return {
		rawMessages,
		searchContext: buildSearchContext(ctx.state, rawMessages),
	};
}

export async function reloadLatestState(
	state: SessionState,
	sessionId: string,
	logger: Logger,
): Promise<void> {
	if (!state.sessionId) {
		state.sessionId = sessionId;
	}

	const latest = await loadSessionState(state.sessionId, logger);
	if (!latest?.prune?.messages) {
		return;
	}

	const latestMessages = loadPruneMessagesState(latest.prune.messages);

	// Replace the persisted compression block graph and its derived indexes from disk.
	// Disk is canonical here, so reload must use last-write-wins state wholesale.
	state.prune.messages.blocksById = latestMessages.blocksById;
	state.prune.messages.activeBlockIds = latestMessages.activeBlockIds;
	state.prune.messages.activeByAnchorMessageId =
		latestMessages.activeByAnchorMessageId;
	state.prune.messages.byMessageId = latestMessages.byMessageId;
	state.prune.messages.nextBlockId = latestMessages.nextBlockId;
	state.prune.messages.nextRunId = latestMessages.nextRunId;
}

export function rebasePlannedCompression(
	plans: PlannedCompression[],
	latestState: SessionState,
): void {
	const inactiveBlockIds = new Set<number>();
	const firstPreviewBlockId = latestState.prune.messages.nextBlockId;
	for (const [index, plan] of plans.entries()) {
		const currentBlockId = firstPreviewBlockId + index;
		for (const blockId of plan.selection.requiredBlockIds) {
			const block = latestState.prune.messages.blocksById.get(blockId);
			if (!block?.active) {
				inactiveBlockIds.add(blockId);
			}
		}
		const consumedBlockIds =
			(plan as { consumedBlockIds?: number[] }).consumedBlockIds ?? [];
		for (const blockId of consumedBlockIds) {
			const block = latestState.prune.messages.blocksById.get(blockId);
			if (!block?.active && block?.deactivatedByBlockId !== currentBlockId) {
				inactiveBlockIds.add(blockId);
			}
		}
	}

	if (inactiveBlockIds.size > 0) {
		const conflictingIds = Array.from(inactiveBlockIds).sort(
			(left, right) => left - right,
		);
		console.warn({
			event: "rebase_rejected",
			conflicting_ids: conflictingIds,
			reason: "consumedBlockIds_inactive",
		});
		throw new RebaseConflict(
			`Planned compression consumed inactive block IDs: ${conflictingIds.map((blockId) => `b${blockId}`).join(", ")}`,
		);
	}
}

export async function persistCompressionState(
	state: SessionState,
	sessionId: string,
	logger: Logger,
	budgetOptions: PersistCompressionBudgetOptions = {},
): Promise<void> {
	if (state.sessionId !== sessionId) {
		logger.warn("Persisting compression state for unexpected session", {
			expectedSessionId: sessionId,
			stateSessionId: state.sessionId,
		});
	}

	state.manualMode = state.manualMode ? "active" : false;
	applyPendingCompressionDurations(state);
	const compactedMessages = compactPruneMessagesState(state.prune.messages);
	if (budgetOptions.budgetsValidated !== true) {
		enforceCompressionBudgets(compactedMessages, budgetOptions);
	}
	await saveSessionState(state, logger, undefined, { alreadyLocked: true });
}

export async function sendCompressionNotification(
	ctx: ToolContext,
	toolCtx: RunContext,
	rawMessages: WithParts[],
	entries: NotificationEntry[],
	batchTopic: string | undefined,
): Promise<void> {
	const params = getCurrentParams(ctx.state, rawMessages, ctx.logger);
	const sessionMessageIds = rawMessages
		.filter((msg) => !isIgnoredUserMessage(msg))
		.map((msg) => msg.info.id);

	await sendCompressNotification(
		ctx.client,
		ctx.logger,
		ctx.config,
		ctx.state,
		toolCtx.sessionID,
		entries,
		batchTopic,
		sessionMessageIds,
		params,
	);
}
