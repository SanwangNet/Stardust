import { ConversationService as CurrentConversationService } from "../../apps/server/dist/conversation.js";

/** Exercise the pre-migration context and synthesis contract on an independent schema 11 database. */
export class ConversationService extends CurrentConversationService {
  constructor(model, path, budget, limit, options) {
    super(model, path, budget, limit, { ...options, legacyContextFixture: true });
  }
}
