import {apiCeiling,rejection} from "./feedback.js";
import {failureCode,scopeIssue} from "./issues.js";
import {MEDIA,admitMedia,isMedia} from "./media.js";
import {protectedCommand} from "./service.js";
export const DAY = 86400000;
export const LIMITS = Object.freeze({
  reads:3000000,writes:78000,ingress:0.76,updates:2000,api:8000,bytes:256*1024*1024,queue:256,
  reserve:60,pauseNotices:300,pressure:230*1024*1024
});
function cap(value,maximum) {
  if(value===undefined) return maximum;
  if(!/^[1-9]\d*$/.test(value) || Number(value)>maximum) throw Error("invalid daily budget");
  return Number(value);
}
export function intakeLimit(m,size,limits=LIMITS) {
  if(m.write>=LIMITS.writes*LIMITS.ingress) return "SQL 写入";
  if(m.read>=LIMITS.reads*LIMITS.ingress) return "SQL 读取";
  if(m.received>=limits.updates) return "业务更新";
  if(m.api+(m.pending||0)>=apiCeiling(limits)) return "Telegram API";
  if(size>LIMITS.bytes) return "存储";
  if((m.pending||0)>=LIMITS.queue) return "队列";
  return "";
}
export class BudgetError extends Error {
  constructor(daily=false,delay=5000,reason="temporary") {
    super("budget"); this.daily=daily; this.delay=delay; this.reason=reason;
  }
}
export class ScopeError extends Error {}
export class QueueFull extends Error {}
export class InvalidUser extends Error {}
const encode = JSON.stringify;
const SKIP=Symbol("no maintenance due");

export class Store {
  constructor(ctx,env,now) {
    this.ctx=ctx;
    this.limits={updates:cap(env.DAILY_UPDATE_LIMIT,LIMITS.updates),api:cap(env.DAILY_API_LIMIT,LIMITS.api)};
    this.sql=ctx.storage.sql;
    this.now=now;
    this.outsideReads=0;
    this.operations=0;
    this.loaded=new WeakMap();
    this.bans=new Map();
    this.cooldowns=new Map();
    this.rejects=0;
    this.scope=env.BOT_TOKEN.split(":")[0]+":"+env.SUPERGROUP_ID+":"+env.LEGACY_MODE;
    for (const ddl of [
      "CREATE TABLE IF NOT EXISTS config (id INTEGER PRIMARY KEY, scope TEXT, usage TEXT)",
      "CREATE TABLE IF NOT EXISTS used_setup_keys (digest TEXT PRIMARY KEY)",
      "CREATE TABLE IF NOT EXISTS users (uid INTEGER PRIMARY KEY, thread INTEGER UNIQUE, data TEXT)",
      "CREATE TABLE IF NOT EXISTS rates (id TEXT PRIMARY KEY, value REAL, stamp INTEGER)",
      "CREATE INDEX IF NOT EXISTS rates_t ON rates(stamp)",
      "CREATE TABLE IF NOT EXISTS seen (update_id INTEGER PRIMARY KEY, sig TEXT UNIQUE, stamp INTEGER)",
      "CREATE INDEX IF NOT EXISTS seen_t ON seen(stamp)",
      "CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, due INTEGER, born INTEGER, tries INTEGER, phase TEXT, data TEXT)",
      "CREATE INDEX IF NOT EXISTS tasks_due ON tasks(due) WHERE due IS NOT NULL",
      "CREATE INDEX IF NOT EXISTS tasks_old ON tasks(born) WHERE due IS NULL"
    ]) this.sql.exec(ddl);
    // Only a brand-new store can be provisional. The first ordinary
    // transaction or approved installation seals its scope permanently.
    this.sql.exec("INSERT OR IGNORE INTO config VALUES (1,?, ?)",this.scope,
      env.SETUP_SECRET ? encode({provisional:true}) : "{}");
  }

  get service() {
    if(!this.serviceCache) {
      const cfg=this.run("SELECT scope,usage FROM config WHERE id=1");
      if(cfg.scope!==this.scope) {
        if(!this.reportedScope) {
          this.reportedScope=true;
          console.warn("binding_error",scopeIssue(cfg.scope,this.scope));
        }
        throw new ScopeError("scope mismatch");
      }
      const usage=JSON.parse(cfg.usage);
      this.checkAlarm=!!usage.pending;
      this.serviceCache=usage.service||{};
    }
    return this.serviceCache;
  }

  run(sql,...args) {
    this.operations++;
    const cursor=this.sql.exec(sql,...args);
    const rows=cursor.toArray();
    if(this.meter) {
      this.meter.read+=cursor.rowsRead;
      this.meter.write+=cursor.rowsWritten;
    } else {
      const day=Math.floor(this.now()/DAY);
      if(this.readDay!==day) { this.readDay=day; this.outsideReads=0; }
      this.outsideReads+=cursor.rowsRead;
    }
    return rows[0];
  }

  // One serialized SQL accounting record per bot. Allow a reserve for draining and GC.
  // These are local circuit breakers; only the provider enforces account-wide quotas.
  // Explicit scopes are limited to setup, migration and diagnostic accounting.
  tx(fn,ingress=false,expectedScope=this.scope,preflight=false) {
    let idle,folded=0;
    const committed=this.ctx.storage.transactionSync(()=>{
      const cfg=this.run("SELECT * FROM config WHERE id=1");
      if(cfg.scope!==expectedScope) throw new ScopeError("scope mismatch");
      const m=JSON.parse(cfg.usage), day=Math.floor(this.now()/DAY);
      if(m.day!==day) Object.assign(m,{day,alerts:undefined,read:0,write:0,received:0,api:0,reserved:0,pauseNotices:0,media:0,mediaGroups:0,
        rejectionsSent:0,firstAlerts:0,unreported:0,mediaRejected:0,mediaClipped:0,mediaPartial:0});
      // Count earlier control admissions once when upgrading during a UTC day.
      m.reserved??=(m.controls||0)+(m.resumes||0);
      delete m.controls;
      delete m.resumes;
      const extra=this.outsideReads;
      m.read+=extra;
      const ratio=ingress ? LIMITS.ingress : 1;
      if(m.write>=LIMITS.writes*ratio || m.read>=LIMITS.reads*ratio ||
        (ingress && (m.received>=this.limits.updates || m.api>=apiCeiling(this.limits)))) throw new BudgetError(true);
      if(ingress && this.sql.databaseSize>LIMITS.bytes) throw new BudgetError();
      const before=m.read, beforeWrite=m.write;
      this.meter=m;
      try {
        if(!preflight) delete m.provisional;
        const result=fn(m);
        // Read-only rejection or maintenance check. Carry reads to the next tx.
        if(m.write===beforeWrite && (result==="limited" || result==="banned" || result===SKIP)) {
          this.outsideReads+=m.read-before;
          return result;
        }
        // Fold denial telemetry into a normal commit, never write just to count a drop.
        folded=this.rejectDay===day ? this.rejects : 0;
        if(folded) m.mediaRejected=(m.mediaRejected||0)+folded;
        m.read++;
        m.write+=2;
        this.operations++;
        this.sql.exec("UPDATE config SET usage=? WHERE id=1",encode(m));
        this.outsideReads-=extra;
        idle=m.pending===0;
        return result;
      } finally { this.meter=null; }
    });
    // Hint only after commit. Alarm settlement always re-reads the actual queue.
    this.rejects-=folded;
    this.idleHint=idle;
    return committed;
  }

  // Token buckets with fractional refill, all updates in the same SQLite transaction.
  take(key,capacity,period,onWait) {
    const now=this.now();
    // Shared counters change on many tasks. Store them in the
    // existing budget commit. Seed from old rates exactly once on upgrade.
    const shared=key==="out" || key==="global" || key==="pauseOut" || key==="feedbackOut";
    const buckets=shared ? (this.meter.buckets??={}) : null;
    const r=buckets?.[key] ?? this.run("SELECT value,stamp FROM rates WHERE id=?",key);
    const left=r ? Math.min(capacity,r.value+Math.max(0,now-r.stamp)*capacity/period) : capacity;
    const remaining=left<1 ? left : left-1;
    if(remaining<1 && onWait) onWait(Math.ceil((1-remaining)*period/capacity));
    if(left<1) return false;
    if(shared) buckets[key]={value:remaining,stamp:now};
    else this.run("INSERT INTO rates VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value,stamp=excluded.stamp",
      key,remaining,now);
    return true;
  }

  // One indexed rate row replaces the old private token bucket. The five
  // distinct rejected messages are bounded even under sustained flooding.
  quiet(uid,onWait) {
    const row=this.run("SELECT value FROM rates WHERE id=?","flood:"+uid);
    const remaining=(row && JSON.parse(row.value).until || 0)-this.now();
    if(remaining>0) onWait?.(remaining,true);
    return remaining>0;
  }
  noteReject(x,n=1) {
    if(x && !isMedia(x)) return;
    const day=Math.floor(this.now()/DAY);
    if(this.rejectDay!==day) { this.rejectDay=day; this.rejects=0; }
    this.rejects+=n;
  }
  // Only true admits an update. A reason identifies a fresh denial, null
  // suppresses a duplicate or a penalty already in force.
  allowPrivate(x,onWait,onBlock,u,onPaced) {
    const id="flood:"+x.uid,now=this.now();
    const media=isMedia(x),m=this.meter;
    const block=(scope,ms,why)=>onBlock?.(scope,ms??((m.day+1)*DAY-now),why);
    if(media && m.media>=MEDIA.daily) {
      // The shared cap is global. Notification suppression is per sender.
      m.mediaStop=(m.day+1)*DAY;
      block("user",undefined,"global");return "daily";
    }
    const row=this.run("SELECT value,stamp FROM rates WHERE id=?",id);
    const v=row?JSON.parse(row.value):{hits:[],left:45};
    if(v.until>now) { onWait?.(v.until-now,true); return null; }
    if(x.sent && x.sent*1000<(v.until||0)) return "expired";
    if(media && v.media?.day<m.day && v.media.count>=MEDIA.personal)
      v.mediaStop=(v.media.day+1)*DAY;
    if(media && x.sent && x.sent*1000<Math.max(m.mediaStop||0,v.mediaStop||0)) return "expired";
    // A rejected album should cost one strike, not ten.
    if(!media && v.hits.some(hit=>hit[0]===x.mid || hit[1]===x.update)) return null;
    if(v.hits.length) v.hits=v.hits.filter(hit=>now-hit[2]<10000);
    const verified=u && (u.verified==="trusted" || u.verified>now) && !u.closed && !u.blockedUntil && !(u.cooldown>now);
    const album=x.group && (verified || v.media?.groups?.some(g=>g[0]===x.group && now-g[1]<60000));
    v.left=row?Math.min(45,v.left+Math.max(0,now-row.stamp)*45/60000):45;
    // Telegram timestamps are only a hint for scheduling. Never mint tokens,
    // bypass daily caps or authorize traffic from a client-supplied timestamp.
    const next=(v.at??(now-1000))+1000;
    const stamped=x.sent && x.sent*1000<=now+1000 && x.sent*1000>=now-DAY;
    // Distinct source seconds and consistent IDs allow pacing in either
    // arrival order. Tokens, actual release time and queue bounds still apply.
    const recent=(v.line||[]).filter(slot=>slot.at>now-1000);
    const consistent=s=>s.sent && (x.sent>s.sent && x.mid>s.mid || x.sent<s.sent && x.mid<s.mid);
    const paced=!x.group && stamped && next>now && consistent(v) && recent.every(consistent);
    const hold=!x.group && stamped && verified && !x.start && x.sent*1000<now-60000 && next<=now;
    if(paced && (next-now>15000 || v.left<1 || recent.length>=16)) return "backlog";
    const eligible=v.left>=1 && (next<=now || album || paced);
    const accepted=media ? admitMedia(v,m,x,now,eligible,block,verified) : eligible;
    // No write for a duplicate rejection or an exhausted personal budget.
    if(accepted===null) return null;
    if(accepted==="tail") return "groups";
    if(accepted) {
      v.left--;
      if(!album) {
        v.at=hold ? now+400 : Math.max(next,now);
        v.sent=stamped?x.sent:0;
        v.mid=x.mid;
        delete v.line;
        if(paced || hold) {
          x.readyAt=v.at;
          if(onPaced) {
            // Only move tasks that are still waiting for their first turn.
            // Slot IDs are local to this user's bounded, persisted rate row.
            const later=recent.filter(s=>s.id && s.at>now && s.mid>x.mid);
            if(later.length) {
              x.readyAt=later[0].at;
              this.run("UPDATE tasks SET due=due+1000 WHERE phase='ready' AND tries=0 AND due>? AND id IN ("+
                later.map(()=>"?").join(",")+")",now,...later.map(s=>s.id));
              for(const s of later) s.at+=1000;
            }
            onPaced(task=>{
              recent.push({sent:x.sent,mid:x.mid,at:x.readyAt,id:task});
              v.line=recent.sort((a,b)=>a.at-b.at);
              this.run("INSERT INTO rates VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value,stamp=excluded.stamp",
                id,encode(v),now);
            });
            return true;
          }
        } else if(v.sent && !x.group) v.line=[{sent:x.sent,mid:x.mid,at:v.at}];
      }
    } else if(v.until>now) {
      v.hits=[];
      onWait?.(v.until-now,true);
    } else if(!media) {
      v.hits.push([x.mid,x.update,now]);
      if(v.hits.length>=5) {
        v.until=now+600000;
        v.hits=[];
        onWait?.(600000,true);
      }
    }
    this.run("INSERT INTO rates VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value,stamp=excluded.stamp",
      id,encode(v),now);
    return accepted || (v.left<1 ? "tokens" : "pace");
  }

  get seenPrefix() { return this.service.generation ? this.service.generation+"|" : ""; }

  unseenSignature(x,prefix=this.seenPrefix) {
    // Telegram may reuse update IDs and private message IDs on another bot.
    const sig=prefix+(x.cb ? "cb:"+x.cb : (x.type==="admin"?"a":"u:"+x.uid)+":"+x.mid);
    const seen=prefix ?
      this.run("SELECT 1 FROM seen WHERE (update_id=? AND substr(sig,1,?)=?) OR sig=?",
        x.update,prefix.length,prefix,sig) :
      this.run("SELECT 1 FROM seen WHERE update_id=? OR sig=?",x.update,sig);
    if(seen) {
      if(this.run("SELECT scope FROM config WHERE id=1").scope!==this.scope) throw new ScopeError("scope mismatch");
      return null;
    }
    return sig;
  }

  remember(x,sig) {
    this.run("INSERT INTO seen VALUES(?,?,?) ON CONFLICT(update_id) DO UPDATE SET sig=excluded.sig,stamp=excluded.stamp",
      x.update,sig,this.now());
  }

  admit(x,inline,onWait,onBlock,onCommit) {
    const prefix=this.seenPrefix;
    const sig=this.unseenSignature(x,prefix);
    if(!sig) return "duplicate";
    const maintenance=protectedCommand(x);
    let wait=0, muted=false, scope, reason, savePaced;
    const waiting=(ms,flood)=>{ wait=ms; muted=flood; onWait?.(ms,flood); };
    const blocked=(s,ms,why)=>{ scope=s; reason=why; onBlock?.(s,ms); };
    const groupKey=x.group && x.type==="private" ? "reject:"+prefix+x.uid+":"+x.group : "";
    const deny=(kind,detail)=>{
      if(x.type!=="private") return kind==="banned"?"banned":"limited";
      // Final rejection and the notification are atomic. A 503 rolls back
      // both. A new message ID remains eligible after the restriction ends.
      this.remember(x,sig);
      if(groupKey) {
        this.run("INSERT OR IGNORE INTO rates VALUES(?,?,?)",groupKey,1,this.now());
        if(!scope && !muted) blocked("group",MEDIA.period);
      }
      const queued=rejection(this,x,kind,wait,scope,reason,detail);
      return {denied:kind,queued,wait};
    };
    return this.tx(m=>{
      if(x.recipient && x.recipient!==m.botName) return "limited";
      if(x.cmd==="/shutdown" || x.cmd==="/migrate") {
        const prompt=m.shutdownRequest;
        if(x.cb && (!prompt || (prompt.cmd||"/shutdown")!==x.cmd || prompt.uid!==x.uid || prompt.mid!==x.mid || prompt.nonce!==x.nonce ||
           prompt.target!==x.target || prompt.expires<=this.now())) return "limited";
        if(!x.cb && (x.mid<=(m.shutdownMid||0) || x.mid<=(m.service?.mid||0))) return "limited";
      }
      let user;
      if(x.type==="private" || x.type==="answer") {
        try { user=this.user(x.uid); }
        catch(e) { if(!(e instanceof InvalidUser)) throw e; user=null; }
        if(groupKey && this.run("SELECT 1 FROM rates WHERE id=?",groupKey)) {
          blocked("group",MEDIA.period);return "limited";
        }
        if(user?.ban) return deny("banned");
        if(x.pausedReject) {
          if((!user && this.scope.endsWith(":import")) || user?.cooldown>this.now() || this.quiet(x.uid))
            return "limited";
          const r=deny("pause","【未转发】本条因服务暂停未完成接收，请确认服务已恢复后补发。");
          if(!r.queued) throw new BudgetError(false,60000,"notice");
          return r;
        }
        const pastCooldown=user?.cooldown && user.cooldown<=this.now()?user.cooldown:0;
        if(x.type==="private" && x.sent && x.sent*1000<Math.max(user?.rejectBefore||0,pastCooldown))
          return "limited";
        if(x.type==="private" && user?.cooldown>this.now() && !user.closed) {
          wait=user.cooldown-this.now();
          return deny("cooldown");
        }
      }
      if((m.pending||0)>=LIMITS.queue+(maintenance?8:0)) throw new BudgetError();
      if(m.api>=this.limits.api) throw new BudgetError(true);
      if(!maintenance && m.api+(m.pending||0)>=apiCeiling(this.limits)) throw new BudgetError();
      const limited=maintenance && intakeLimit(m,this.sql.databaseSize,this.limits);
      if(x.cmd==="/usage" && !this.take("usage:"+x.uid,1,60000,onWait)) return "limited";
      if(maintenance) {
        if(!this.take("maintenance:"+x.uid,12,60000)) return "limited";
      } else if(x.type==="private") {
        const now=this.now();
        if(user?.closed) return deny("closed","当前对话已关闭。本条未转发。");
        if(user?.blockedUntil>now) return deny("blocked","正在核对话题，本条未转发，请稍后重发。");
        if(user && !x.start) {
          const verified=user.verified==="trusted" || user.verified>now;
          if((verified || user.challenge?.until>now) && user.pending.length>=(verified?10:5)) {
            if(x.group && !verified) {
              const kept=user.pending.filter(item=>item.group===x.group).length;
              if(kept) m.mediaClipped=(m.mediaClipped||0)+1;
              return deny("full","验证前最多暂存 5 条消息。本相册已暂存 "+kept+" 项，超出的项目未保存。请先答题，再核对并补发缺少的内容。");
            }
            return deny("full","待发消息已满，本条未转发，请稍后重发。");
          }
        }
        const allowed=this.allowPrivate(x,waiting,blocked,user,save=>{savePaced=save;});
        if(allowed==="backlog") return deny("backlog","【积压】等待转发的消息过多，本条未转发。请稍后只补发缺少的内容。");
        // A retry or an existing penalty must not generate another alert.
        if(allowed==="expired" || (allowed===null && scope!=="user")) return "limited";
        if(allowed!==true) {
          reason??=allowed;
          return deny(muted?"muted":"limited");
        }
      } else if((x.type==="answer" && this.quiet(x.uid,onWait)) ||
          !this.take(x.type+":"+x.uid,x.type==="answer"?8:45,60000,onWait)) return "limited";
      // Normal traffic cannot spend the reserve. Charge an eligible command
      // only once, after deduplication, in the same commit as its queue row.
      let refill=500;
      if(limited || !this.take("global",120,60000,ms=>refill=ms)) {
        if(!maintenance) throw new BudgetError(false,refill,"refill");
        if(m.reserved>=LIMITS.reserve) throw new BudgetError(true);
        m.reserved++;
      } else m.received++;
      this.remember(x,sig);
      if(!maintenance) onCommit?.(m);
      if(x.readyAt) {
        // Do not release ahead of an earlier private message. Check the
        // conversation generation again before processing delayed items.
        x.pacedEpoch=user?.epoch||1;
        savePaced(this.push(x,Math.max(0,x.readyAt-this.now())));
        return "delayed";
      }
      // Buffer only references from the allowlisted group. No user mutation,
      // permission grant or outgoing action until the whole batch is checked.
      if(x.type==="admin" && x.group && !x.cmd && !x.event && !x.boundary &&
         this.scope.endsWith(":fresh")) return this.stageStaff(x);
      // No active/ready job may be overtaken. A sleeping album can absorb
      // further private items in the same transaction as admission.
      const head=x.type==="private" && x.group && m.pending ? this.next() : null;
      const handled=(!m.pending || head?.due>this.now()) && inline && inline(x,head,user);
      if(handled) {
        if(handled==="appended" && head) return {sleepUntil:head.due};
        if(!m.pending) return "handled";
        if(x.group && this.due()>this.now()) return "delayed";
        return "queued";
      }
      this.push(x);
      return "queued";
    },!maintenance);
  }

  stageStaff(x) {
    const now=this.now(), state=this.meter.service;
    const key="staff:"+JSON.stringify([state?.generation||0,state?.epoch||0,x.uid,x.thread,x.group]);
    // Indexed pointer in the existing expiring rate table. Only an unstarted
    // batch can change. Never append during a live role check or a retry.
    const row=this.run("SELECT t.id,t.due,t.data FROM rates r JOIN tasks t ON t.id=r.value WHERE r.id=? AND t.phase='ready' AND t.tries=0 AND t.due>?",key,now);
    if(row) {
      const job=JSON.parse(row.data);
      if(job.type==="staffAlbum" && job.key===key && job.actor===x.uid && job.thread===x.thread &&
         job.ids.length<MEDIA.items) {
        job.ids.push(x.mid);
        job.last=now;
        if(job.ids.length===MEDIA.items) {
          this.run("UPDATE tasks SET data=?,due=? WHERE id=?",encode(job),now,row.id);
          return "queued";
        }
        this.run("UPDATE tasks SET data=? WHERE id=?",encode(job),row.id);
        return {sleepUntil:row.due};
      }
    }
    let u;
    try { u=this.byThread(x.thread); }
    catch(e) { if(e instanceof InvalidUser) return "handled"; throw e; }
    if(!u || u.ban || u.closed || x.mid<=(u.lastControl||0)) return "handled";
    const task=this.push({type:"staffAlbum",key,uid:u.uid,epoch:u.epoch,actor:x.uid,
      thread:x.thread,ids:[x.mid]},MEDIA.window);
    this.run("INSERT INTO rates VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value,stamp=excluded.stamp",
      key,task,now);
    return "delayed";
  }

  promote(row,job) {
    // Reuse only the sole active row. Otherwise normal tail insertion preserves order.
    if(this.meter.pending!==1) return false;
    if(this.meter.service?.epoch) job.serviceEpoch=this.meter.service.epoch;
    this.run("UPDATE tasks SET data=?,tries=0 WHERE id=?",encode(job),row.id);
    return true;
  }
  // The user record links to a single durable buffer. Keep item IDs in
  // the task so additional photos change neither the user nor the due index.
  album(id,u,k,actor=0,head) {
    const row=head?.id===id ? head : this.run("SELECT phase,data FROM tasks WHERE id=? AND due IS NOT NULL",id);
    if(row?.phase!=="ready") throw new InvalidUser();
    const job=JSON.parse(row.data);
    if(job.type!=="flush" || job.k!==k || job.actor!==actor || job.uid!==u.uid || job.epoch!==u.epoch ||
       job.thread!==u.thread || (job.serviceEpoch||0)!==(this.meter.service?.epoch||0) ||
       !Array.isArray(job.ids) || !job.ids.length || job.ids.length>=MEDIA.items) throw new InvalidUser();
    return job;
  }
  sendAlbum(id,job,ids) {
    const data={...job,type:"send",ids:ids.sort((a,b)=>a-b)};
    delete data.k;
    delete data.key;
    delete data.last;
    if(this.meter.pending===1) {
      this.run("UPDATE tasks SET data=?,due=?,tries=0 WHERE id=?",encode(data),this.now(),id);
    } else {
      // Keep existing moderation and other ready work ahead of this delivery.
      this.finish({id});
      this.push(data);
    }
  }
  push(data,delay=0) {
    const m=this.meter;
    if((m.pending||0)>=320) throw new QueueFull();
    if(m.service?.epoch) data={...data,serviceEpoch:m.service.epoch};
    m.pending=(m.pending||0)+1;
    // Prioritize new service commands in FIFO order, without changing retry deadlines.
    const now=this.now(), due=protectedCommand(data) ? 0 : now+delay;
    const sql="INSERT INTO tasks(due,born,tries,phase,data) VALUES(?,?,0,'ready',?)";
    const link=data.readyAt || data.type==="flush" || data.type==="staffAlbum" || data.type==="receipt";
    return this.run(link?sql+" RETURNING id":sql,due,now,encode(data))?.id;
  }
  due() {
    return this.run("SELECT due FROM tasks WHERE due IS NOT NULL ORDER BY due,id LIMIT 1")?.due;
  }
  next() {
    return this.run("SELECT * FROM tasks WHERE due IS NOT NULL ORDER BY due,id LIMIT 1");
  }
  finish(row, failure="",issue) {
    this.meter.pending--;
    if(failure) {
      // Retain only delivery references, never the callback, question or message body.
      const {type,uid,ids,mid,thread,update,ticket}=failure==="invalid" ? {} : JSON.parse(row.data);
      if(type==="receipt") this.meter.unreported=(this.meter.unreported||0)+1;
      const code=failureCode(failure,issue),generation=this.meter.service?.generation;
      this.run("UPDATE tasks SET due=NULL,phase=?,data=? WHERE id=?",failure,
        encode({type,uid,ids,mid,thread,update,ticket,code,generation}),row.id);
      console.warn("delivery_"+failure,row.id,code);
    } else this.run("DELETE FROM tasks WHERE id=?",row.id);
  }
  defer(row,ms,attempt=true) {
    if(attempt && (row.tries>=3 || this.now()+ms-row.born>3600000)) {
      this.finish(row,"exhausted");
      return false;
    }
    this.run("UPDATE tasks SET due=?,tries=tries+?,phase='ready' WHERE id=?",
      this.now()+ms,attempt?1:0,row.id);
    return true;
  }
  user(uid,raw=false) {
    return this.decodeUser(uid,this.run("SELECT thread,data FROM users WHERE uid=?",uid),raw);
  }
  byThread(thread) {
    const row=this.run("SELECT uid,thread,data FROM users WHERE thread=?",thread);
    if(!row) return;
    const user=this.decodeUser(row.uid,row);
    if(user.thread===thread) return user;
  }
  decodeUser(uid,row,raw=false) {
    if(!row) return;
    let user;
    try { user=JSON.parse(row.data); } catch { throw new InvalidUser(); }
    if(!user || user.uid!==uid || !Array.isArray(user.pending) ||
       !user.albums || typeof user.albums!=="object" || Array.isArray(user.albums)) throw new InvalidUser();
    if((user.thread??null)!==row.thread) throw new InvalidUser();
    // Keep the cutover independent of table size. Materialize a fresh
    // identity only on save. Even recovery reads cannot use retired state.
    const generation=this.service.generation;
    if(generation && user.generation!==generation) {
      row.retired=user.generation||0;
      user={uid,thread:null,epoch:1,verified:0,closed:false,ban:!!user.ban,albums:{},pending:[],generation};
    }
    this.loaded.set(user,row);
    // Invalidate old buffers lazily, without a table sweep or touching trust/ban.
    const epoch=this.service.epoch||0;
    if(!raw && (user.serviceEpoch||0)!==epoch) {
      row.normalized=true;
      user.pending=[];
      user.albums={};
      delete user.challenge;
      if(!user.blockedUntil) delete user.creating;
      user.serviceEpoch=epoch;
    }
    return user;
  }
  stableMapping(u) {
    const row=this.loaded.get(u);
    return u.thread && u.lastActive && row?.thread===u.thread && !row.normalized;
  }
  inheritedBan(u) {
    return u?.ban && !u.thread && this.loaded.get(u)?.retired!==undefined;
  }
  lookup(thread) {
    const generation=this.service.generation;
    if(!generation) return this.run("SELECT uid FROM users WHERE thread=?",thread)?.uid;
    return this.run("SELECT uid FROM users WHERE thread=? AND json_extract(data,'$.generation')=?",thread,generation)?.uid;
  }
  threadTaken(thread) {
    return !!this.run("SELECT 1 FROM users WHERE thread=?",thread) ||
      (this.service.generation && !!this.run("SELECT 1 FROM retired_topics WHERE thread=?",thread));
  }
  save(u) {
    // Eviction is safe even on rollback. Never cache an authorization.
    this.bans.delete(u.uid);
    this.cooldowns.delete(u.uid);
    const original=this.loaded.get(u), now=this.now();
    if(original?.retired!==undefined && original.thread) {
      this.run("INSERT INTO retired_topics(thread,uid,generation) VALUES(?,?,?)",original.thread,u.uid,original.retired);
    }
    if(this.meter.service?.generation) u.generation=this.meter.service.generation;
    if(!original && !u.lastActive && this.meter.service?.epoch) u.serviceEpoch=this.meter.service.epoch;
    if(original && original.thread===(u.thread??null)) {
      // Only unlinked accounts expire. Avoid updating the unique thread index
      // and lastActive on every ordinary message or read-only command.
      if(u.lastActive && (u.thread || now-u.lastActive<DAY) && encode(u)===original.data) return;
      u.lastActive=now;
      this.run("UPDATE users SET data=? WHERE uid=?",encode(u),u.uid);
      this.loaded.delete(u);
      return;
    }
    this.loaded.delete(u);
    u.lastActive=now;
    this.run("INSERT INTO users VALUES(?,?,?) ON CONFLICT(uid) DO UPDATE SET thread=excluded.thread,data=excluded.data",
      u.uid,u.thread||null,encode(u));
  }
  collect(manual=false) {
    const now=this.now(), pressure=this.sql.databaseSize>=LIMITS.pressure;
    let next;
    this.tx(m=>{
      const urgent=pressure && (!m.pressureAt || now>=m.pressureAt);
      if(!manual && !urgent && m.nextGc>now) { next=m.nextGc; return SKIP; }
      // Leave headroom for drain, diagnostics and a bounded batch of index writes.
      if(m.write>LIMITS.writes-600 || m.read>LIMITS.reads-2000) {
        next=now+300000;
        return SKIP;
      }
      let scanned=0, removed=0;
      if(this.scope.endsWith(":fresh") && (manual || urgent || !m.sweepAt || now>=m.sweepAt)) {
        // The existing UNIQUE(thread) index also orders NULL entries by rowid (uid).
        const batch=pressure ? 96 : 48;
        const expired=[];
        let changes=0;
        this.operations++;
        const cursor=this.sql.exec("SELECT uid,data FROM users WHERE thread IS NULL AND uid>? ORDER BY uid LIMIT ?",m.sweep||0,batch);
        const rows=cursor.toArray();
        m.read+=cursor.rowsRead;
        for(const row of rows) {
          // Bound both deletes and legacy timestamp repairs. Resume at the first unread row.
          if(changes>=24) break;
          scanned++;
          m.sweep=row.uid;
          let u;
          try { u=JSON.parse(row.data); } catch { continue; }
          if(!u || u.uid!==row.uid || u.thread || u.ban) continue;
          if(m.service?.generation && u.generation!==m.service.generation) {
            if(Number.isSafeInteger(u.lastActive) && u.lastActive>0 && u.lastActive<=now-30*DAY) {
              expired.push(row.uid);
              changes++;
            }
            continue;
          }
          if(u.closed || u.creating ||
             u.verified==="trusted" || u.verified>now || u.blockedUntil>now ||
             u.cooldown>now || u.challenge?.until>now) continue;
          if(!u.lastActive) { u.lastActive=now; this.save(u); changes++; continue; }
          if(!Number.isSafeInteger(u.lastActive) || u.lastActive<0 || u.lastActive>now-30*DAY) continue;
          expired.push(row.uid);
          changes++;
        }
        // Selection and deletion share this transaction. Bind all IDs, including retired users.
        removed=expired.length;
        if(removed) this.run("DELETE FROM users WHERE thread IS NULL AND uid IN ("+
          expired.map(()=>"?").join(",")+")",...expired);
        if(scanned===rows.length && rows.length<batch) m.sweep=0;
        m.sweepAt=now+(m.sweep || pressure ? 300000 : 3600000);
        m.gcStats={at:now,scanned,removed};
      }
      const writes=m.write;
      this.run("DELETE FROM seen WHERE update_id IN (SELECT update_id FROM seen WHERE stamp<? ORDER BY stamp LIMIT 24)",now-2*DAY);
      this.run("DELETE FROM rates WHERE rowid IN (SELECT rowid FROM rates WHERE stamp<? ORDER BY stamp LIMIT 24)",now-DAY);
      this.run("DELETE FROM tasks WHERE id IN (SELECT id FROM tasks WHERE due IS NULL AND born<? ORDER BY born LIMIT 16)",now-7*DAY);
      // No alarm loop. Back off when cleanup has no effect even after restart.
      const progress=removed>0 || m.write>writes;
      if(pressure) m.pressureAt=now+(progress?60000:900000);
      next=m.nextGc=pressure ? m.pressureAt : now+(m.write-writes>=16?60000:300000);
    });
    return next;
  }
}
