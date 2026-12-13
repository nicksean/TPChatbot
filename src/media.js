// Only private inbound attachments use this budget. Never retain a file identifier.
export const MEDIA=Object.freeze({
  daily:800,personal:100,minute:30,groups:3,gap:10000,window:2000,items:10,
  pending:2,strikes:3,period:30000,mute:900000
});
export const isMedia=x=>x.type==="private" && !!(x.media || x.group);
export const blockKey=(x,scope)=>scope==="all" ? "media" :
  scope==="user" ? "media:"+x.uid : scope==="group" ?
    "album:"+x.uid+":"+x.group : "item:"+x.uid+":"+x.mid;

// Negative entries only. Eviction and cold starts fall back to SQL.
export function cacheBlock(map,key,until) {
  if(map.size>=512 && !map.has(key)) map.delete(map.keys().next().value);
  map.set(key,until);
}
const albumScopes=["all","user","group"], singleScopes=["all","user","item"];
export function mediaBlock(map,x,now) {
  if(!map.size || !isMedia(x)) return;
  for(const scope of x.group?albumScopes:singleScopes) {
    const key=blockKey(x,scope), until=map.get(key);
    if(until>now) return {scope,ms:until-now};
    if(until!==undefined) map.delete(key);
  }
}

// Reuse the per-user flood record. The rolling windows survive restarts and UTC rollover.
export function admitMedia(v,m,x,now,eligible,onBlock) {
  const a=v.media??={items:[],groups:[],hits:[]};
  if(a.day!==m.day) { a.day=m.day; a.count=0; }
  if(a.count>=MEDIA.personal) { onBlock("user"); return null; }
  while(a.items.length && a.items[0]<=now-60000) a.items.shift();
  while(a.groups.length && a.groups[0][1]<=now-60000) a.groups.shift();
  while(a.hits.length && a.hits[0][2]<=now-MEDIA.period) a.hits.shift();
  const hit=a.hits.find(h=>h[0]===x.mid || h[1]===x.update || (x.group && h[3]===x.group));
  if(hit) {
    if(x.group && hit[3]===x.group) onBlock("group",hit[2]+MEDIA.period-now);
    else if(!x.group && hit[0]===x.mid) onBlock("item",hit[2]+MEDIA.period-now);
    return null;
  }
  const group=x.group && a.groups.find(g=>g[0]===x.group);
  const blocked=x.group && (group ? now-group[1]>=MEDIA.window || group[2]>=MEDIA.items :
    a.groups.length>=MEDIA.groups || (a.groups.length && now-a.groups.at(-1)[1]<MEDIA.gap));
  if(!eligible || blocked || a.items.length>=MEDIA.minute) {
    a.hits.push([x.mid,x.update,now,x.group||""]);
    if(a.hits.length>=MEDIA.strikes) {
      v.until=now+MEDIA.mute;
      a.hits=[];
    } else onBlock(x.group?"group":"item",MEDIA.period);
    return false;
  }
  if(group) group[2]++;
  else if(x.group) {
    a.groups.push([x.group,now,1]);
    m.mediaGroups=(m.mediaGroups||0)+1;
  }
  a.items.push(now);
  a.count++;
  m.media=(m.media||0)+1;
  if(m.media>=MEDIA.daily) onBlock("all");
  else if(a.count>=MEDIA.personal) onBlock("user");
  return true;
}
