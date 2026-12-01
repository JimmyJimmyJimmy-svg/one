/** Public API of the messaging app: events it emits, jobs it runs, functions other apps may call. */
import type { EntityRef } from "@one/contract";

declare module "@one/contract" {
  interface OneEvents {
    "messaging.message.posted": { channelId: string; messageId: string; authorId: string; threadRootId: string | null; mentions: string[] };
    "messaging.message.edited": { channelId: string; messageId: string };
    "messaging.message.deleted": { channelId: string; messageId: string };
    "messaging.channel.created": { channelId: string; kind: "public" | "private" | "dm" | "group_dm" };
    "messaging.channel.archived": { channelId: string };
    "messaging.member.joined": { channelId: string; principalId: string };
    "messaging.member.left": { channelId: string; principalId: string };
    "messaging.agent.acted": { agentId: string; runId: string; tool: string; ok: boolean };
  }
  interface OneJobs {
    "messaging.unfurl": { messageId: string };
    "messaging.agent_reply": { runId: string; confirmed?: boolean };
  }
  interface OneModuleCalls {
    /**
     * Post into a channel as the calling principal (event handlers post as the Automations agent).
     * `channel` is a channel id or a slug ("sales" / "#sales"). Give text, a card, or both.
     * Throws when the channel does not exist or the caller may not post there.
     */
    "messaging.post": {
      input: { channel: string; text?: string; card?: EntityRef; threadRootId?: string };
      output: { messageId: string; channelId: string; url: string };
    };
  }
}

export {};
