/** JSON shapes returned by the messaging API (shared by server and client). Types only. */
import type { EntityResolution } from "@one/contract";

export type ChannelKind = "public" | "private" | "dm" | "group_dm";

export interface PersonView {
  id: string;
  name: string;
  kind: "user" | "agent";
  avatarUrl: string | null;
  description?: string;
  /** The workspace's rule-based Automations principal (not an AI agent): shown as "App", never "AI". */
  system?: true;
}

export interface SidebarChannel {
  id: string;
  kind: ChannelKind;
  /** "#sales" style name for channels; the other people's names for DMs. */
  name: string;
  slug: string | null;
  unread: number;
  mentions: number;
  muted: boolean;
  starred: boolean;
  lastMessageAt: string | null;
  /** DMs: the other people. */
  people?: PersonView[];
  /** DMs with one other person: is that person active now. */
  active?: boolean;
  archived: boolean;
}

export interface SidebarView {
  me: PersonView;
  channels: SidebarChannel[];
  canCreate: boolean;
  canBrowse: boolean;
}

export interface ReactionView {
  emoji: string;
  count: number;
  mine: boolean;
  names: string[];
}

export interface AttachmentView {
  id: string;
  name: string;
  contentType: string;
  size: number;
  url: string;
}

export interface UnfurlView {
  url: string;
  title: string | null;
  description: string | null;
  siteName: string | null;
}

export interface AgentRunView {
  id: string;
  agent: PersonView;
  status: "queued" | "running" | "done" | "failed" | "awaiting_confirmation" | "confirmed";
  steps: { tool: string; ok: boolean; summary: string }[];
  /**
   * Everyone: plain tool label + fixed text. A person who may approve also gets the exact tool id, every
   * input value that will run (`rows`), the model's sentence as a labelled `note`, and `key` to send with Approve.
   */
  pending: { tool: string; description: string; toolId?: string; title?: string; rows?: { label: string; value: string }[]; note?: string; key?: string } | null;
  error: string | null;
  /** The agent's reply message, once posted (lets a reader match a reply to its own trigger). */
  replyId: string | null;
  canConfirm: boolean;
  /** the answer used the requester's access, so it went to their direct conversation with the agent. */
  answeredPrivately?: boolean;
  /** Who it went to; absent when that is the reader. */
  requesterName?: string;
  /** v1.2.1: an automation with nobody answerable started it; people who manage AI agents approve. */
  noRequester?: boolean;
}

export interface MessageView {
  id: string;
  channelId: string;
  seq: number;
  threadRootId: string | null;
  alsoInChannel: boolean;
  author: PersonView;
  kind: "user" | "system" | "card";
  body: string;
  /** Names for mention tokens in body: id -> name. */
  mentionNames: Record<string, string>;
  card: (EntityResolution & { verb?: string }) | null;
  unfurls: UnfurlView[];
  reactions: ReactionView[];
  attachments: AttachmentView[];
  replyCount: number;
  lastReplyAt: string | null;
  replyParticipants: PersonView[];
  pinned: boolean;
  editedAt: string | null;
  deletedAt: string | null;
  createdAt: string;
  agentRuns: AgentRunView[];
  canEdit: boolean;
  canDelete: boolean;
  /** Your own messages only: the key your tab sent it with (matches the message while it was being sent). */
  clientKey?: string;
}

export interface ChannelView {
  id: string;
  kind: ChannelKind;
  name: string;
  slug: string | null;
  topic: string;
  description: string;
  isDefault: boolean;
  archived: boolean;
  memberCount: number;
  isMember: boolean;
  people?: PersonView[];
  prefs: { notify: "all" | "mentions" | "none"; muted: boolean; starred: boolean } | null;
  lastReadSeq: number;
  canPost: boolean;
  canManage: boolean;
  canPin: boolean;
}

export interface MessagePage {
  channel: ChannelView;
  messages: MessageView[];
  /** True when older messages exist before the first returned. */
  hasMore: boolean;
}

export interface ChannelDetails {
  channel: ChannelView;
  members: (PersonView & { role: "owner" | "member"; active: boolean })[];
  pins: MessageView[];
  files: (AttachmentView & { createdAt: string; uploadedBy: string })[];
  feeds: { id: string; eventType: string; label: string; paused: boolean }[];
  availableFeeds: { type: string; label: string }[];
  canManageFeeds: boolean;
}

export interface SearchResult {
  message: MessageView;
  channelName: string;
}

export interface PostResult {
  message: MessageView;
  /** "ai_off": an agent was mentioned but AI features are off; nothing was sent to the agent. */
  notice: "ai_off" | "ai_limit" | "agent_no_permission" | null;
  /** Earlier messages this request carried (`earlier`) that it posted itself. */
  carried?: { clientKey: string; message: MessageView }[];
  /** Keys of earlier messages that were already on the server. */
  alreadyPosted?: string[];
}
