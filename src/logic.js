import {quote,outcome,rejection,closedText,pastClosed} from "./feedback.js";
import {questions} from "./questions.js";
import {DAY} from "./store.js";
import {setClosed,duringClosure,previousSession,endRestriction,beforeUnban,liftBan} from "./denials.js";
import {MEDIA} from "./media.js";

const random = n => crypto.getRandomValues(new Uint32Array(1))[0] % n;
export function question(draw=random) {
  if (draw(2)) return questions[draw(questions.length)];
  // Pick the operation and operand widths directly. Ordering a subtraction
  // keeps its result nonnegative without rejecting or redrawing any pair.
  const subtract=draw(2)===1, twoDigits=draw(2)===1;
  let a=10+draw(90), b=twoDigits ? 10+draw(90) : 1+draw(9);
  if(subtract && b>a) [a,b]=[b,a];
  const answer=subtract ? a-b : a+b;
  const first=Math.max(0,answer-draw(4));
  const options=[first,first+1,first+2,first+3];
  return {question:a+(subtract?" 减 ":" 加 ")+b+" 等于几？",correct_answer:String(answer),
    incorrect_answers:options.filter(n=>n!==answer).map(String)};
}
const token = () => crypto.randomUUID().replaceAll("-","");
const fresh = uid => ({uid,thread:null,epoch:1,verified:0,closed:false,ban:false,albums:{},pending:[]});
const trusted = (u,now) => u.verified==="trusted" || u.verified>now;
const startReady="验证有效，可以发送消息。";
const expire = (u) => {
  u.epoch++;
  u.pending=[];
  u.albums={};
  delete u.challenge;
};

export class Logic {
  // Import only a frozen, dedicated KV namespace. Never refresh an imported row.
  async load(uid,thread) {
    const db=this.db, kv=this.env.TOPIC_MAP, legacy=this.env.LEGACY_MODE==="import";
    if(thread && !legacy) return db.byThread(thread);
    if(thread) {
      uid=db.lookup(thread);
      if(!uid && legacy) {
        const back=await kv.get("thread:"+thread);
        if(!back) return;
        uid=Number(back);
        if(!Number.isSafeInteger(uid)||uid<=0) throw new Error("legacy");
      }
      if(!uid) return;
    }
    let u=db.user(uid);
    if(!u) {
      u=fresh(uid);
      if(legacy) {
        const [raw,ban,verified,recheck]=await Promise.all(["user:","banned:","verified:","needs_verify:"].map(k=>kv.get(k+uid)));
        u.ban=!!ban;
        // TTL of an old verification cannot be inferred from its value.
        if(verified==="trusted" && !recheck) u.verified="trusted";
        if(raw!==null) {
          const rec=JSON.parse(raw), t=Number(rec.thread_id);
          if(!Number.isSafeInteger(t)||t<=1 || (await kv.get("thread:"+t))!==String(uid) ||
             (rec.closed!==undefined && typeof rec.closed!=="boolean")) throw new Error("mapping");
          u.thread=t;
          u.closed=!!rec.closed;
        }
      }
    }
    if(thread && u.thread!==thread) return;
    return u;
  }

  notify(chat,text,thread,mid) {
    this.db.push({type:"notice",chat,text,thread,mid});
  }

  // Queue a single terminal result before dropping a buffer, in the same
  // transaction. Do not expose the other messages or their contents.
  cancelBuffer(u,cause,task,advice="") {
    if(!u.pending.length) return;
    const text="【未转发】"+cause+"，暂存的 "+u.pending.length+" 项已取消。";
    const id=outcome(this.db,u.uid,text+advice+(task?"任务 "+task:""),u.pending[0].mid);
    u.pending=[];
    return id;
  }

  challenge(u,x) {
    const db=this.db, now=this.now();
    if(u.challenge?.until>now) return true;
    // Never put a message into a buffer whose quiz cannot be issued.
    let wait;
    if(!db.take("quiz:"+u.uid,3,300000,ms=>wait=ms,false,undefined,u)) {
      rejection(db,x,"quizWait",wait);
      return false;
    }
    const q=question();
    const opts=[q.correct_answer,...q.incorrect_answers];
    for(let i=opts.length-1;i>0;i--) {
      const j=random(i+1);
      [opts[i],opts[j]]=[opts[j],opts[i]];
    }
    u.challenge={token:token(),until:now+180000,fail:0,correct:opts.indexOf(q.correct_answer)};
    db.push({type:"quiz",uid:u.uid,token:u.challenge.token,question:q.question,opts});
    return true;
  }

  // Admission can merge an album while the queue sleeps. Keep migration
  // lookups, callbacks and all work behind ready tasks on the recoverable queue.
  inlinePrivate(x,head,u) {
    if(x.type!=="private" || this.env.LEGACY_MODE!=="fresh") return false;
    // Start new challenges only in the pump, after any storage backoff.
    if(u?.ban) return true;
    const now=this.now();
    if(!u || (!trusted(u,now) && !(u.challenge?.until>now))) return false;
    const result=this.incoming(u,x,head);
    if(!result) this.db.save(u);
    return result==="appended" ? result : true;
  }

  incoming(u,x,head) {
    const db=this.db, now=this.now();
    if(u.ban) return;
    if(u.closed) {
      if(db.take("closed:"+u.uid,1,60000)) this.notify(u.uid,closedText(x.group),undefined,x.mid);
      return;
    }
    // Recheck after the queue wakes, including old jobs without pacedEpoch.
    if(previousSession(u,x.sent) || beforeUnban(u,x) || (u.topicLostSecond && !x.sent)) {
      rejection(db,x,"boundary",0,undefined,undefined,"【未转发】会话状态已变更，请核对后重发。");
      return;
    }
    if(duringClosure(u,x.sent)) {
      rejection(db,x,"late",0,undefined,undefined,pastClosed);
      return;
    }
    if(!trusted(u,now) && u.challenge && u.challenge.until<=now) {
      this.cancelBuffer(u,"验证已过期");
      expire(u);
    }
    if(u.blockedUntil) {
      if(now<u.blockedUntil) {
        if(db.take("blocked:"+u.uid,1,60000)) this.notify(u.uid,"正在核对话题，本条未转发，请稍后重发。",undefined,x.mid);
        return;
      }
      delete u.creating;
      delete u.blockedUntil;
      expire(u);
      u.verified=0;
    }
    if(u.cooldown>now) return;
    const verified=trusted(u,now);
    if(!verified) {
      if(!u.challenge && u.pending.length) {
        this.cancelBuffer(u,"验证未完成");
        expire(u);
      }
      if(!this.challenge(u,x)) return;
    }
    if(!x.start) {
      // Avoid rebuilding an empty buffer and serializing an unchanged account.
      // Newly imported mappings and epoch resets must still be saved.
      if(!u.pending.length && !u.creating && verified && db.stableMapping(u)) {
        return this.route(u,x,0,head);
      }
      if(u.pending.length>=(verified?10:5)) {
        if(x.group && !verified) {
          if(db.take("albumFull:"+u.uid,1,60000)) {
            const kept=u.pending.filter(item=>item.group===x.group).length;
            this.notify(u.uid,"验证前最多暂存 5 条消息。本相册已暂存 "+kept+" 项，超出的项目未保存。请先答题，再核对并补发缺少的内容。",undefined,x.mid);
          }
        } else if(db.take("full:"+u.uid,1,60000)) this.notify(u.uid,"待发消息已满，本条未转发，请稍后重发。",undefined,x.mid);
        return;
      }
      const item={mid:x.mid,group:x.group};
      if(u.unbannedSecond) item.banVersion=u.banVersion||0;
      if(u.topicLostSecond) item.sent=x.sent;
      u.pending.push(item);
    }
    if(!verified) return;
    if(x.start) db.push({type:"notice",chat:u.uid,text:startReady,startEpoch:u.epoch});
    this.release(u);
  }

  answer(u,x) {
    const c=u.challenge;
    let changed=false, success, attempt, text;
    if(!u.ban && !u.closed && c && c.token===x.token && c.mid===x.mid && c.until>this.now()) {
      changed=true;
      if(x.choice===c.correct) {
        text="验证通过";
        const days=Number(this.env.VERIFIED_DAYS);
        u.verified=this.now()+(Number.isInteger(days)&&days>=7&&days<=30?days:30)*DAY;
        delete u.strikes;
        if(u.cooldown) endRestriction(u,u.cooledAt,u.cooldown,"cooldown",this.now());
        delete u.cooldown;
        delete u.challenge;
        success={epoch:u.epoch,verifiedUntil:u.verified};
        this.db.push({type:"answered",uid:u.uid,mid:x.mid,...success});
      } else if(++c.fail>=3) {
        u.strikes=Math.min(4,(u.strikes||0)+1);
        const minutes=[5,15,30,60][u.strikes-1];
        this.cancelBuffer(u,"验证未通过");
        expire(u);
        if(u.cooldown) endRestriction(u,u.cooledAt,u.cooldown,"cooldown",this.now());
        u.cooledAt=this.now();
        u.cooldown=u.cooledAt+minutes*60000;
        attempt={epoch:u.epoch,cooldownUntil:u.cooldown};
      } else {
        text="答案错误，请重试。";
        attempt={epoch:u.epoch,quizMid:c.mid,wrongAttempt:c.fail};
      }
    } else text="验证无效或已过期，请重发消息。";
    if(!u.ban && (changed || !(u.cooldown>this.now())))
      this.db.push({type:"answerNotice",uid:x.uid,cb:x.cb,text,...(success??attempt)});
    if(success) this.release(u);
    return changed;
  }

  release(u) {
    if(!u.pending.length || u.closed || u.ban || !trusted(u,this.now())) return;
    // Check only affected buffers, including older references without proof.
    if(u.unbannedSecond || u.topicLostSecond) {
      const current=item=>(!u.unbannedSecond || item.banVersion===(u.banVersion||0)) &&
        (!u.topicLostSecond || item.sent>u.topicLostSecond);
      const stale=u.pending.filter(item=>!current(item));
      if(stale.length) {
        u.pending=u.pending.filter(current);
        outcome(this.db,u.uid,"【未转发】无法确认旧消息所属会话，请核对后补发。编号 "+
          stale.map(item=>item.mid).join("、"),stale[0].mid);
        if(!u.pending.length) return;
      }
    }
    if(!u.thread) {
      if(!u.creating) {
        u.creating=token();
        this.db.push({type:"create",uid:u.uid,ticket:u.creating});
      }
      return;
    }
    for(const item of u.pending) this.route(u,item);
    u.pending=[];
  }

  // Group identifiers are local to a source chat. Grouped messages are forwarded
  // by ID via Telegram's native batch methods; never reconstruct a file payload.
  route(u,{mid,group,sent},actor=0,head) {
    const job={uid:u.uid,epoch:u.epoch,thread:u.thread,actor};
    if(actor) job.sent=sent||0;
    const db=this.db;
    if(!group) {
      db.push({...job,type:"send",ids:[mid]});
      return "routed";
    }
    const k=JSON.stringify([actor?this.group:u.uid,actor?u.thread:0,actor,group,u.epoch]);
    const album=u.albums[k];
    if(!album) {
      // Verification can release several older groups together. Flush the
      // oldest private group before opening a fourth, without dropping its IDs.
      const keys=Object.keys(u.albums);
      let open=keys.length;
      if(!actor && open>=MEDIA.pending) {
        const priv=keys.filter(key=>u.albums[key].private);
        if(priv.length>=MEDIA.pending) {
          const oldest=priv[0], id=u.albums[oldest].task;
          const buffered=db.album(id,u,oldest);
          db.sendAlbum(id,buffered,buffered.ids);
          delete u.albums[oldest];
          open--;
        }
      }
      if(open>=10) {
        db.push({...job,type:"send",ids:[mid]});
        return "routed";
      }
      const task=db.push({...job,type:"flush",k,group:actor?group:undefined,ids:[mid]},MEDIA.window);
      u.albums[k]={task,private:!actor};
      return;
    }
    // Pre-upgrade albums keep their original timeout and user-side IDs.
    if(!album.task) {
      if(!album.ids.includes(mid) && album.ids.length<MEDIA.items) album.ids.push(mid);
      return;
    }
    const buffered=db.album(album.task,u,k,actor,head);
    if(!buffered.ids.includes(mid)) {
      buffered.ids.push(mid);
      if(actor) buffered.sent=Math.min(buffered.sent||0,sent||0);
    }
    if(buffered.ids.length===MEDIA.items) {
      db.sendAlbum(album.task,buffered,buffered.ids);
      delete u.albums[k];
      return;
    }
    buffered.last=this.now();
    db.run("UPDATE tasks SET data=? WHERE id=?",JSON.stringify(buffered),album.task);
    return "appended";
  }

  controlFamily(x) {
    if(x.event || x.cmd==="/open" || x.cmd==="/close") return "topic";
    if(x.cmd==="/ban" || x.cmd==="/unban") return "ban";
    if(x.cmd==="/reset" || x.cmd==="/trust") return "verify";
  }

  superseded(u,x) {
    const family=this.controlFamily(x);
    return family && x.mid<=(u.controlOrder?.[family]??u.lastAction??u.lastControl??0);
  }

  manage(u,x) {
    const db=this.db;
    // A client-side reopen cannot release an explicit /close or supersede
    // an outstanding /open. Only a native close may be undone by an event.
    if(x.event==="opened" && u.closed && !u.nativeClosed) return;
    const family=this.controlFamily(x);
    if(family) {
      // Legacy records have one watermark. Seed once, before any independent
      // control can advance the reply fence. Never let a retry undo a ban.
      const old=u.lastAction||u.lastControl||0;
      const order=u.controlOrder??={ban:old,topic:old,verify:old};
      order[family]=x.mid;
      delete u.lastAction;
      if(family==="ban" && (u.ban || x.cmd==="/ban"))
        order.verify=Math.max(order.verify,x.mid);
    }
    if(x.event) {
      if(u.closed===(x.event==="closed") && !u.topicPending) return;
      this.cancelBuffer(u,"会话状态已改变");
      u.lastControl=Math.max(u.lastControl||0,x.mid);
      delete u.topicPending;
      const at=x.event==="closed" && x.sent ? Math.min(this.now(),x.sent*1000) : this.now();
      if(x.event==="closed" && !u.closed) u.nativeClosed=true;
      else delete u.nativeClosed;
      setClosed(u,x.event==="closed",at);
      expire(u);
      return;
    }
    if(x.cmd==="/info") {
      // Render the current mapping at dispatch, including after a 429.
      db.push({type:"notice",chat:this.group,thread:u.thread,infoUid:u.uid});
      return;
    }
    // A no-op only supersedes older commands in the same family.
    if((x.cmd==="/trust" && !u.ban && u.verified==="trusted" && !u.cooldown) ||
       (x.cmd==="/unban" && !u.ban) || (x.cmd==="/ban" && u.ban))
      return this.confirmControl(u,x,"状态未变 "+x.cmd);
    if(x.cmd==="/open" && !u.closed)
      return db.push({type:"notice",chat:this.group,topicUid:u.uid,topicId:u.thread,topicMid:x.mid,
        closed:false,text:"话题 "+u.thread+" · 本地会话已开启，未重复操作。"});
    u.lastControl=Math.max(u.lastControl||0,x.mid);
    this.cancelBuffer(u,"会话状态已改变");
    expire(u);
    if((x.cmd==="/reset" || (x.cmd==="/trust" && !u.ban)) && u.cooldown)
      endRestriction(u,u.cooledAt,Math.min(this.now(),u.cooldown),"cooldown",this.now());
    switch(x.cmd) {
      case "/ban": u.ban=true; u.bannedAt=this.now(); u.verified=0; break;
      case "/unban": liftBan(u,this.now()); break;
      case "/reset": u.verified=0; u.cooldown=0; delete u.strikes; break;
      case "/trust":
        if(u.ban) return this.confirmControl(u,x,"请先解除封禁。");
        u.verified="trusted"; u.cooldown=0; delete u.strikes; break;
      case "/close":
      case "/open":
        // Block both directions until Telegram confirms the requested state.
        delete u.nativeClosed;
        setClosed(u,true,this.now());
        u.topicPending=x.mid;
        db.push({type:"topic",uid:u.uid,actor:x.uid,thread:u.thread,epoch:u.epoch,mid:x.mid,closed:x.cmd==="/close"});
        return;
      default: throw new Error("command");
    }
    this.confirmControl(u,x,"本地状态已更新 "+x.cmd);
  }

  confirmControl(u,x,text) {
    if(x.cmd==="/trust" || x.cmd==="/reset")
      return this.db.push({type:"notice",chat:this.group,text,thread:u.thread,
        verifyUid:u.uid,verifyMid:x.mid,verifyCmd:x.cmd,ban:u.ban});
    this.db.push({type:"notice",chat:this.group,text,thread:u.thread,
      banUid:u.uid,banMid:x.mid,ban:u.ban});
  }

  // Only advisory notices use these checks. Never filter a delivery outcome.
  currentStart(x,u) {
    if(x.startEpoch===undefined && x.text!==startReady) return true;
    const now=this.now();
    return u && (x.startEpoch===undefined || x.startEpoch===u.epoch) &&
      !u.closed && !u.ban && !(u.cooldown>now) && !(u.blockedUntil>now) && trusted(u,now);
  }

  refreshGroupNotice(x) {
    if(x.verifyUid) {
      const u=this.db.user(x.verifyUid);
      if(!u || u.thread!==x.thread || u.controlOrder?.verify!==x.verifyMid || u.ban!==x.ban) return false;
      return x.verifyCmd==="/trust" ? u.ban || u.verified==="trusted" : !trusted(u,this.now());
    }
    if(x.cleanupUid) return this.cleanupAdvice(x,x.cleanupUid,x.proof?.thread);
    // Pre-upgrade jobs have only the original text. Recognize exact templates
    // and check the linked record before sending any assertion about it.
    if(!x.thread) {
      if(x.topicUid || !x.text?.startsWith("话题 ")) return true;
      const lost=/^话题 ([1-9]\d*) 已失效，用户 ([1-9]\d*) 仍受限。请核对，等一秒后在 General 按需执行 (?:\/open \2(?:、\/unban \2)?|\/unban \2)。$/.exec(x.text);
      if(lost) return this.cleanupAdvice(x,Number(lost[2]),Number(lost[1]));
      const open=/^话题 ([1-9]\d*) · 本地会话已开启，未重复操作。$/.exec(x.text);
      return !open || this.db.byThread(Number(open[1]))?.closed===false;
    }
    if(x.banUid) return true;
    if(!x.infoUid) {
      if(x.text==="请先解除封禁。") return this.db.byThread(x.thread)?.ban===true;
      const verification=/^(?:本地状态已更新|状态未变) \/(trust|reset)$/.exec(x.text);
      if(verification) {
        const u=this.db.byThread(x.thread);
        return u && (verification[1]==="trust" ? !u.ban && u.verified==="trusted" : !trusted(u,this.now()));
      }
      const info=/^UID ([1-9]\d*) · 话题 ([1-9]\d*)(?: · 已封禁)?(?: · 已关闭)? · (?:永久信任|已验证|未验证)$/.exec(x.text);
      if(!info) return true;
      if(Number(info[2])!==x.thread) return false;
      x.infoUid=Number(info[1]);
    }
    const u=this.db.user(x.infoUid);
    if(!u || u.thread!==x.thread) return false;
    x.text="UID "+u.uid+" · 话题 "+u.thread+(u.ban?" · 已封禁":"")+(u.closed?" · 已关闭":"")+
      (u.verified==="trusted"?" · 永久信任":trusted(u,this.now())?" · 已验证":" · 未验证");
    return true;
  }

  // The loss record survives a partial recovery, unlike the user epoch.
  // Render only the restrictions still attached to that same loss event.
  cleanupAdvice(x,uid,thread) {
    const u=this.db.user(uid), proof=u?.lostTopic;
    if(!proof || !(thread>1) || u.thread || u.creating || u.topicPending || proof.thread!==thread ||
       (x.proof && (proof.mid!==x.proof.mid || proof.second!==x.proof.second))) return false;
    const cmds=[u.closed && "/open "+uid,u.ban && "/unban "+uid].filter(Boolean);
    if(!cmds.length) return false;
    x.text="话题 "+thread+" 已失效，用户 "+uid+" 仍受限。请核对，等一秒后在 General 按需执行 "+cmds.join("、")+"。";
    return true;
  }

  currentTopic(u,x) {
    return u && u.thread===x.thread && (x.mid ? u.topicPending===x.mid : u.epoch===x.epoch) &&
      this.db.lookup(x.thread)===u.uid;
  }

  topicResult(x,confirmed) {
    const db=this.db,u=db.user(x.uid);
    if(!this.currentTopic(u,x)) return;
    delete u.topicPending;
    const now=this.now();
    // For a linked topic only a confirmed /open advances the session. Native topic
    // events use setClosed directly and do not advance this fence.
    if(confirmed && !x.closed) this.advanceSession(u,now);
    setClosed(u,!confirmed || x.closed,now);
    db.save(u);
    const action=x.closed?"关闭":"开启";
    // General remains reachable even if Telegram has closed the topic.
    const text="话题 "+x.thread+" · "+(confirmed ?
      "Telegram 已确认"+action+"，本地会话已"+action+"。" :
      "Telegram 未确认"+action+"，本地转发保持关闭。请核对话题状态与权限。");
    db.push({type:"notice",chat:this.group,text,topicUid:x.uid,topicId:x.thread,epoch:u.epoch,
      topicMid:x.mid,closed:u.closed});
  }

  advanceSession(u,now) {
    u.reopenedSecond=Math.max(u.reopenedSecond||0,Math.floor(now/1000));
    u.reopenVersion=(u.reopenVersion||0)+1;
  }

  restoreMissingTopic(u,x) {
    const proof=u?.lostTopic, opening=x.cmd==="/open";
    if(!proof || u.thread || u.uid!==x.recoveryUid || u.creating || u.topicPending ||
       !(proof.thread>1 && proof.mid>0 && proof.second>0) ||
       !(x.mid>proof.mid && x.sent>proof.second) || this.superseded(u,x) ||
       !(opening?u.closed:x.cmd==="/unban" && u.ban))
      return this.notify(this.group,"未执行。请核对失效话题记录和用户 ID，正常话题请在原话题操作。");
    const now=this.now();
    // No Telegram topic remains to reopen. Never reuse its ID or trust.
    expire(u);
    u.verified=0;
    u.lastControl=Math.max(u.lastControl||0,x.mid);
    if(opening) {
      this.advanceSession(u,now);
      setClosed(u,false,now);
      delete u.nativeClosed;
    } else liftBan(u,now);
    if(!u.closed && !u.ban) delete u.lostTopic;
    this.db.save(u);
    const state=u.ban?"仍处于封禁。":u.closed?"会话仍关闭。":"用户须重新发消息并验证，旧消息不补发。";
    this.recoveryNotice(u,"用户 "+u.uid+(opening?" 已解除关闭。":" 已解封。")+state);
  }

  recoveryNotice(u,text) {
    this.db.push({type:"notice",chat:this.group,text,recoveredUid:u.uid,epoch:u.epoch});
  }

  lost(u,notify=true) {
    if(u.thread) {
      // End an active session atomically with unlinking. Restricted users
      // still have to pass the separate /open and /unban checks.
      const now=this.now();
      if(!u.closed && !u.ban) this.advanceSession(u,now);
      u.topicLostSecond=Math.max(u.topicLostSecond||0,Math.floor(now/1000));
      this.db.rememberLostTopic(u.thread,now);
    }
    if(u.pending.length) {
      const groups=new Set(u.pending.map(item=>item.group).filter(Boolean));
      const advice=notify && !u.ban ? "请重新验证，"+(groups.size?"核对整组后只补发缺项。":"核对后补发。") : "";
      const id=this.cancelBuffer(u,"原话题不可用",undefined,advice);
      if(id) {
        for(const group of groups) this.db.markAlbumNotice(this.db.albumNoticeKey({uid:u.uid,group}));
        notify=false;
      }
    }
    // A pending private flush will issue its own actionable album outcome.
    if(notify && Object.values(u.albums).some(a=>a.private && a.task)) notify=false;
    expire(u);
    u.thread=null;
    u.verified=0;
    delete u.creating;
    if(notify && !u.ban) this.notify(u.uid,"原话题不可用。请重新验证，只补发确认缺少的消息。");
  }

  plan(x,u) {
    const thread=x.thread ? {message_thread_id:x.thread} : {};
    const admin={chat_id:this.group,...thread};
    switch(x.type) {
      case "notice":
        if(x.chat!==this.group && u?.ban) return;
        return ["sendMessage",{chat_id:x.chat,...thread,...quote(x.mid),text:x.text}];
      case "remove": return ["deleteMessage",{chat_id:this.group,message_id:x.mid}];
      case "answerNotice": return ["answerCallbackQuery",{callback_query_id:x.cb,text:x.text}];
      case "answered": return ["editMessageText",{chat_id:x.uid,message_id:x.mid,text:"验证通过。"}];
      case "quiz":
        if(!u || u.ban || u.closed || u.challenge?.token!==x.token || u.challenge.until<=this.now()) return;
        return ["sendMessage",{chat_id:x.uid,text:"请选择正确答案\n"+x.question,
          reply_markup:{inline_keyboard:x.opts.map((text,i)=>[{text,callback_data:"v:"+x.token+":"+i}])}}];
      case "create":
        if(!u || u.thread || u.creating!==x.ticket || u.ban || u.closed || !trusted(u,this.now())) return;
        return ["createForumTopic",{chat_id:this.group,name:"会话 "+x.ticket.slice(0,10)}];
      case "topic":
        if(this.currentTopic(u,x)) return [x.closed?"closeForumTopic":"reopenForumTopic",admin];
        return;
      case "send":
        if(!u || u.epoch!==x.epoch || u.thread!==x.thread || this.db.lookup(x.thread)!==u.uid) return;
        if(u.ban || u.closed || (!x.actor && !trusted(u,this.now()))) return;
        if (!Array.isArray(x.ids) || !x.ids.length || x.ids.length>10 ||
            x.ids.some((id,i)=>!Number.isSafeInteger(id) || id<=0 || (i && id<=x.ids[i-1]))) return;
        const target=x.actor ? {chat_id:u.uid,from_chat_id:this.group} : {...admin,from_chat_id:u.uid};
        const plural=x.ids.length>1;
        const method=(x.actor?"copy":"forward")+(plural?"Messages":"Message");
        return [method,{...target,...(plural?{message_ids:x.ids}:{message_id:x.ids[0]})}];
    }
  }
}
