import type { StarcoreDefinition } from "../starcore.js";
import { qqBotExtension } from "./qq-bot.js";
import { webChatExtension } from "./web-chat.js";

export const bundledExtensions: StarcoreDefinition[] = [webChatExtension, qqBotExtension];
export const bundledStarcores = bundledExtensions;
