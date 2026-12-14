import type { StarcoreDefinition } from "../starcore.js";
import { qqBotExtension } from "./qq-bot.js";
import { sandboxStarcore } from "./sandbox.js";
import { webChatExtension } from "./web-chat.js";

export const bundledExtensions: StarcoreDefinition[] = [
  webChatExtension,
  qqBotExtension,
  sandboxStarcore,
];
export const bundledStarcores = bundledExtensions;
