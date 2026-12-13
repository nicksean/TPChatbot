import { register, restore } from "./src/setup.js";
import { DurableObject } from "cloudflare:workers";
import { Engine, webhook } from "./src/bot.js";

export default { fetch: webhook };

export class BotState extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.engine = new Engine(ctx, env);
  }
  async fetch(request) {
    if (request.url==="https://internal/setup") return register(this.engine,request);
    if (request.url.startsWith("https://internal/restore/") || request.url.startsWith("https://internal/migrate/")) return restore(this.engine,request);
    if (request.url!=="https://internal/accept" || request.method!=="POST") return new Response(null,{status:404});
    return this.engine.accept(await request.json());
  }
  async alarm() {
    await this.engine.drain();
  }
}
