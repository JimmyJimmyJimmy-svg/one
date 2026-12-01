"use client";
/**
 * Client entry for the shell's chat panel (owner directive 2026-11-28: chat openable from anywhere). The shell
 * lazy-loads this and renders it in its panel slot; see ChatPaneProps for what the shell passes.
 */
export { ChatPane as default, type ChatPaneProps } from "./ui/ChatPane";
