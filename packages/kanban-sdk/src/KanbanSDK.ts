import {
  SignerRequiredError,
  ViewKeyRequiredError,
  type SubscriptionHandle,
  type KanbanCtx,
  type KanbanSigner,
  type NostrRuntime,
} from "./contracts";
import { normalizeRelayList } from "./discovery/relays";
import { KANBAN_KINDS } from "./kinds";
import { SimplePoolRuntime } from "./runtime/pool";
import * as boardLists from "./services/boardLists";
import * as boards from "./services/boards";
import * as cards from "./services/cards";
import * as comments from "./services/comments";
import * as invitations from "./services/invitations";
import * as members from "./services/members";
import * as team from "./services/team";
import type {
  BoardDraft,
  BoardInvitation,
  BoardListRef,
  CardDraft,
  CommentDraft,
  KanbanBoard,
  KanbanBoardList,
  KanbanCard,
  KanbanComment,
} from "./types";

/** Cross-app default relay set. Keep any override a superset or boards stop syncing. */
export const DEFAULT_RELAYS = [
  "wss://relay.formstr.app",
  "wss://relay.damus.io/",
  "wss://nos.lol/",
  "wss://relay.primal.net/",
];

export interface KanbanSDKOptions {
  /** Without one, reads work and every write throws SignerRequiredError. */
  signer?: KanbanSigner;
  relays?: string[];
  runtime?: NostrRuntime;
  /** Invitation gift-wrap wire kind. Defaults to 1059 — see `KanbanCtx.wrapKind`. */
  wrapKind?: number;
  /** `k` discriminator on those wraps. Defaults to 1053 — see `KanbanCtx.wrapType`. */
  wrapType?: number;
  wrapTimestamps?: "jittered" | "real";
}

export class KanbanSDK {
  private readonly ctx: KanbanCtx;
  private readonly ownsRuntime: boolean;

  constructor(options: KanbanSDKOptions = {}) {
    const runtime = options.runtime ?? new SimplePoolRuntime();
    this.ownsRuntime = options.runtime === undefined;
    this.ctx = {
      getSigner: async () => {
        if (!options.signer) throw new SignerRequiredError("This operation");
        return options.signer;
      },
      runtime,
      relays: normalizeRelayList(options.relays ?? DEFAULT_RELAYS),
      wrapKind: options.wrapKind ?? KANBAN_KINDS.inviteGiftWrap,
      wrapType: options.wrapType ?? KANBAN_KINDS.inviteWrapType,
      wrapTimestamps: options.wrapTimestamps,
    };
  }

  get relays(): readonly string[] {
    return this.ctx.relays;
  }

  dispose(): void {
    if (this.ownsRuntime) this.ctx.runtime.dispose?.();
  }

  /** Private or public — the caller does not branch, the codec does. */
  async createBoard(draft: BoardDraft): Promise<KanbanBoard> {
    if (!draft.private) return boards.createBoard(this.ctx, draft);
    const { board } = await boards.createPrivateBoard(this.ctx, draft);
    return board;
  }

  /** The board list the private board was linked into, alongside the board. */
  createPrivateBoard(draft: BoardDraft): Promise<{ board: KanbanBoard; list: KanbanBoardList }> {
    return boards.createPrivateBoard(this.ctx, { ...draft, private: true });
  }

  /**
   * The creator writes the board event and bakes any admin patches into it. An
   * admin writes a patch of their own. Anybody else gets `NotAnAdminError`.
   */
  updateBoard(board: KanbanBoard, changes: Partial<BoardDraft>): Promise<KanbanBoard> {
    return boards.saveBoard(this.ctx, board, changes);
  }

  fetchBoards(params: { authors?: string[]; maintainedBy?: string } = {}): Promise<KanbanBoard[]> {
    return boards.fetchBoards(this.ctx, params);
  }

  fetchPrivateBoards(): Promise<KanbanBoard[]> {
    return boards.fetchPrivateBoards(this.ctx);
  }

  /** A `32301:` coordinate needs its view key; a `30301:` one must not be given one. */
  fetchBoardByCoordinate(coordinate: string, viewKey?: string): Promise<KanbanBoard | null> {
    if (coordinate.startsWith(`${KANBAN_KINDS.privateBoard}:`)) {
      if (!viewKey) throw new ViewKeyRequiredError(coordinate);
      return boards.fetchPrivateBoardByCoordinate(this.ctx, coordinate, viewKey);
    }
    return boards.fetchBoardByCoordinate(this.ctx, coordinate);
  }

  deleteBoard(board: KanbanBoard): Promise<void> {
    return boards.deleteBoard(this.ctx, board);
  }

  createCard(board: KanbanBoard, draft: CardDraft): Promise<KanbanCard> {
    return board.isPrivate
      ? cards.createPrivateCard(this.ctx, board, draft)
      : cards.createCard(this.ctx, board, draft);
  }

  updateCard(
    board: KanbanBoard,
    card: KanbanCard,
    changes: Partial<CardDraft>,
  ): Promise<KanbanCard> {
    return board.isPrivate
      ? cards.updatePrivateCard(this.ctx, board, card, changes)
      : cards.updateCard(this.ctx, board, card, changes);
  }

  moveCard(
    board: KanbanBoard,
    allCards: KanbanCard[],
    cardId: string,
    targetStatus: string,
    targetIndex: number,
  ): Promise<KanbanCard> {
    return board.isPrivate
      ? cards.movePrivateCard(this.ctx, board, allCards, cardId, targetStatus, targetIndex)
      : cards.moveCard(this.ctx, board, allCards, cardId, targetStatus, targetIndex);
  }

  fetchCards(board: KanbanBoard): Promise<KanbanCard[]> {
    return board.isPrivate
      ? cards.fetchPrivateCards(this.ctx, board)
      : cards.fetchCards(this.ctx, board);
  }

  /**
   * Drop a board from our own lists. What a member means by "remove this board":
   * `deleteBoard` is the owner's alone.
   */
  leaveBoard(board: KanbanBoard): Promise<void> {
    return boards.leaveBoard(this.ctx, board);
  }

  /**
   * Hide a card without a tombstone, or restore one. The way to take down a card
   * somebody else wrote: only its own author can `deleteCard` it.
   */
  binCard(board: KanbanBoard, card: KanbanCard, binned = true): Promise<KanbanCard> {
    return cards.binCard(this.ctx, board, card, binned);
  }

  deleteCard(card: KanbanCard): Promise<void> {
    return cards.deleteCard(this.ctx, card);
  }

  createBoardList(title?: string): Promise<KanbanBoardList> {
    return boardLists.createBoardList(this.ctx, title);
  }

  fetchBoardLists(): Promise<KanbanBoardList[]> {
    return boardLists.fetchBoardLists(this.ctx);
  }

  addBoardToList(list: KanbanBoardList, ref: BoardListRef): Promise<KanbanBoardList> {
    return boardLists.addBoardToList(this.ctx, list, ref);
  }

  removeBoardFromList(list: KanbanBoardList, coordinate: string): Promise<KanbanBoardList> {
    return boardLists.removeBoardFromList(this.ctx, list, coordinate);
  }

  lookupBoardViewKey(coordinate: string): Promise<string | undefined> {
    return boardLists.lookupBoardViewKey(this.ctx, coordinate);
  }

  // ── Sharing (Plan 3) ──────────────────────────────────

  /** Only the creator may invite somebody as an admin. */
  invite(
    board: KanbanBoard,
    invitees: { pubkey: string; role: "admin" | "participant" }[],
    message?: string,
  ): Promise<KanbanBoard> {
    return members.inviteMembers(this.ctx, board, invitees, message);
  }

  /** Creator-only. Lets `pubkey` re-column the board and manage its roster. */
  promoteToAdmin(board: KanbanBoard, pubkey: string): Promise<KanbanBoard> {
    return members.promoteToAdmin(this.ctx, board, pubkey);
  }

  /** Creator-only. Retires every patch they wrote and leaves them a participant. */
  demoteAdmin(board: KanbanBoard, pubkey: string): Promise<KanbanBoard> {
    return members.demoteAdmin(this.ctx, board, pubkey);
  }

  fetchMembers(board: KanbanBoard): Promise<members.BoardMember[]> {
    return members.fetchMembers(this.ctx, board);
  }

  /**
   * Rotates the board key by default, because an un-rotated removal revokes
   * nothing. Check `rotated` on the result: an admin cannot rotate, so their
   * removal takes the person off the roster and leaves their key working.
   */
  removeMember(
    board: KanbanBoard,
    pubkey: string,
    opts: { rotate?: boolean } = {},
  ): Promise<members.RemovalResult> {
    return members.removeMember(this.ctx, board, pubkey, opts);
  }

  /** Boards whose owner has signalled we were removed. Advisory — see the service. */
  fetchRemovalNotices(): Promise<members.RemovalNotice[]> {
    return members.fetchRemovalNotices(this.ctx);
  }

  /** Cuts off removed members. O(cards), not atomic, and not retroactive. */
  rotateBoardKey(
    board: KanbanBoard,
    opts: { remove?: string[] } = {},
  ): Promise<members.RotationResult> {
    return members.rotateBoardKey(this.ctx, board, opts);
  }

  fetchInvitations(): Promise<BoardInvitation[]> {
    return invitations.fetchInvitations(this.ctx);
  }

  acceptInvitation(
    invitation: BoardInvitation,
    opts: { listId?: string } = {},
  ): Promise<KanbanBoardList> {
    return invitations.acceptInvitation(this.ctx, invitation, opts);
  }

  dismissInvitation(invitation: BoardInvitation): Promise<void> {
    return invitations.dismissInvitation(this.ctx, invitation);
  }

  createComment(board: KanbanBoard, cardId: string, draft: CommentDraft): Promise<KanbanComment> {
    return comments.createComment(this.ctx, board, cardId, draft);
  }

  updateComment(
    board: KanbanBoard,
    comment: KanbanComment,
    changes: Partial<CommentDraft>,
  ): Promise<KanbanComment> {
    return comments.updateComment(this.ctx, board, comment, changes);
  }

  fetchComments(board: KanbanBoard, cardId?: string): Promise<KanbanComment[]> {
    return comments.fetchComments(this.ctx, board, cardId);
  }

  deleteComment(comment: KanbanComment): Promise<void> {
    return comments.deleteComment(this.ctx, comment);
  }

  // ── Team boards ───────────────────────────────────────

  /** A private board run by several people. `relay` keeps its changes in one order. */
  createTeamBoard(draft: BoardDraft, relay?: string): Promise<KanbanBoard> {
    return team.createTeamBoard(this.ctx, draft, relay);
  }

  /** `firstKey` is the key from the invitation. Null if it doesn't open the board. */
  openTeam(coordinate: string, firstKey: string): Promise<KanbanBoard | null> {
    return team.openTeam(this.ctx, coordinate, firstKey);
  }

  refreshTeam(board: KanbanBoard): Promise<KanbanBoard> {
    return team.refreshTeam(this.ctx, board);
  }

  /** Add or remove people and computers, or change the title and columns. */
  changeTeam(board: KanbanBoard, change: team.TeamChange, message?: string): Promise<KanbanBoard> {
    return team.changeTeam(this.ctx, board, change, message);
  }

  /** For an admin's app to call when `board.team.needsKey`. */
  renewTeamKey(board: KanbanBoard): Promise<KanbanBoard> {
    return team.renewTeamKey(this.ctx, board);
  }

  watchTeam(board: KanbanBoard, onChange: () => void): SubscriptionHandle {
    return team.watchTeam(this.ctx, board, onChange);
  }
}
