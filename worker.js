import { DurableObject } from "cloudflare:workers";
import { Engine, webhook } from "./src/bot.js";

export default { fetch: webhook };

export class BotState extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.engine = new Engine(ctx, env);
  }
  async fetch(request) {
    return this.engine.accept(await request.json());
  }
  async alarm() {
    await this.engine.drain();
  }
}
