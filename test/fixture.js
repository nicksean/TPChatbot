import { DatabaseSync } from "node:sqlite";
import { Engine,webhook } from "../src/bot.js";
import { register, restore } from "../src/setup.js";

export function readyResult(method,body) {
  if(method==="getMe") return {is_bot:true,id:555};
  if(method==="getChat") return {id:-100123,type:"supergroup",is_forum:true};
  if(method==="getChatMember" && body.user_id===555)
    return {user:{id:555,is_bot:true},status:"administrator",can_manage_topics:true};
  if(method==="getChatAdministrators")
    return [33,44].map(id=>({user:{id,is_bot:false},status:"administrator"}));
}
export function rig(legacy=false) {
  const raw=new DatabaseSync(":memory:");
  let time=1800000000000, alarm=null, seq=0, topic=100, fixture=0;
  const sql={databaseSize:0,exec(s,...args) {
    const stmt=raw.prepare(s);
    const rows=stmt.all(...args);
    return {toArray:()=>rows,rowsRead:rows.length,rowsWritten:/^(INSERT|UPDATE|DELETE)/i.test(s)?
      raw.prepare("SELECT changes() AS n").get().n:0};
  }};
  const ctx={pending:[],waitUntil(p){this.pending.push(p);},storage:{
    sql,async getAlarm(){return alarm;},async setAlarm(at){alarm=at;},async deleteAlarm(){alarm=null;},
    transactionSync(f) {
      raw.exec("BEGIN");
      try {const result=f();raw.exec("COMMIT");return result;}
      catch(e){raw.exec("ROLLBACK");throw e;}
    }
  }};
  const env={BOT_TOKEN:"555:"+"X".repeat(32),SUPERGROUP_ID:"-100123",ADMIN_IDS:"33,44",
    SETUP_SECRET:"b".repeat(32),WEBHOOK_SECRET:"X".repeat(42),LEGACY_MODE:legacy?"import":"fresh",FREE_PLAN_CONFIRMED:"yes"};
  const calls=[],roles=new Set([33,44]);
  const state={calls,roles,env,raw,ctx,advance:ms=>time+=ms,now:()=>time,stubCalls:0};
  const api=async(env,method,body)=>{
    calls.push({method,...body});
    const special=state.override?.(method,body);
    if(special) return special;
    const ready=readyResult(method,body);
    if(ready) return {ok:true,result:ready};
    if(method==="getChatMember") return {ok:true,result:{user:{id:body.user_id},
      status:roles.has(body.user_id)?"administrator":"member"}};
    if(["closeForumTopic","reopenForumTopic"].includes(method)) return {ok:true,result:true};
    if(method==="createForumTopic") return {ok:true,result:{message_thread_id:++topic}};
    const one=()=>({message_id:++fixture,chat:{id:body.chat_id},message_thread_id:body.message_thread_id});
    return {ok:true,result:body.message_ids?body.message_ids.map(one):one()};
  };
  state.restart=()=>{state.bot=new Engine(ctx,env,state.now,api);state.db=state.bot.db;};
  state.restart();
  env.BOT={idFromName:n=>n,get:()=>({fetch:async(url,init)=>{
    state.stubCalls++;
    if(url.startsWith("https://internal/restore/") || url.startsWith("https://internal/migrate/")) return restore(state.bot,new Request(url,init));
    if(url==="https://internal/setup") return register(state.bot,new Request(url,init));
    return state.bot.accept(JSON.parse(init.body));
  }})};
  state.request=async(data,opts={})=>{
    const auth=opts.auth??env.WEBHOOK_SECRET;
    const res=await webhook(new Request((opts.origin||"https://test.invalid")+(opts.path||"/webhook"),{
      method:opts.method||"POST",headers:{"content-type":opts.content||"application/json",
        "X-Telegram-Bot-Api-Secret-Token":auth||""},body:opts.method==="GET"?undefined:
        typeof data==="string"?data:JSON.stringify(data)}),env);
    state.lastResponse=res;
    return res.status;
  };
  state.pump=async()=>{
    await Promise.all(ctx.pending.splice(0));
    for(let i=0;i<10&&state.db.next()?.due<=time;i++) await state.bot.drain();
  };
  state.send=async data=>{const code=await state.request(data);await state.pump();return code;};
  state.pm=(uid,mid,group="",text="private-sample")=>({update_id:++seq,message:{
    from:{id:uid},message_id:mid,chat:{type:"private",id:uid},text,media_group_id:group}});
  state.admin=(thread,text,actor=33,group="")=>({update_id:++seq,message:{
    from:{id:actor},message_id:seq,chat:{type:"supergroup",id:-100123},text,
    message_thread_id:thread,media_group_id:group}});
  state.answer=(uid,c,choice=c.correct)=>({update_id:++seq,callback_query:{id:String(seq),from:{id:uid},
    data:"v:"+c.token+":"+choice,message:{from:{id:555},message_id:c.mid,chat:{type:"private",id:uid}}}});
  state.seed=(uid,thread)=>state.db.tx(()=>state.db.save({uid,thread,verified:"trusted",
    ban:false,closed:false,epoch:1,albums:{},pending:[]}));
  state.count=name=>calls.filter(c=>c.method===name).length;
  state.failures=()=>raw.prepare("SELECT phase FROM tasks WHERE due IS NULL").all().map(r=>r.phase);
  return state;
}
