import { configured } from "./src/edge.js";
import { register, restore } from "./src/setup.js";
import { DurableObject } from "cloudflare:workers";
import { Engine, webhook } from "./src/bot.js";

export default {
  fetch:webhook,
  async scheduled(_event,env) {
    if(!configured(env)) return;
    const res=await env.BOT.get(env.BOT.idFromName("singleton")).fetch("https://internal/maintenance",{method:"POST"});
    if(!res.ok) throw Error("maintenance failed");
  }
};

export class BotState extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.engine = new Engine(ctx, env);
  }
  async fetch(request) {
    if(request.url==="https://internal/maintenance" && request.method==="POST") {
      await this.engine.scheduledCleanup();
      return new Response(null,{status:204});
    }
    if (request.url==="https://internal/setup") return register(this.engine,request);
    if (request.url.startsWith("https://internal/restore/") || request.url.startsWith("https://internal/migrate/")) return restore(this.engine,request);
    if (request.url!=="https://internal/accept" || request.method!=="POST") return new Response(null,{status:404});
    return this.engine.accept(await request.json());
  }
  async alarm() {
    await this.engine.drain();
  }
}
