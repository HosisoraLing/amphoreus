/** Source-scoped, admission-backed social context; no automatic global recall. */
import type { GatewayEvent } from './model.ts'
import type { AmphoreusStore } from './store.ts'
import { memoryId, type MemoryStore } from './memory.ts'
import { mainInput } from './main-input.ts'
import { promptText, type PromptSettings } from './prompts.ts'
export function resolveSocialContextPolicy(mode:'heart'|'hybrid') {
  return {injectRecentMessages:false,injectPeopleSummary:false,attachTopicTid:true,attachMissedSummary:mode==='hybrid',autoRecallMemory:false}
}
interface Plan {text:string;ids:string[];mode:string;tokens:number;topicVersion?:string}
const key=(event:GatewayEvent)=>JSON.stringify([event.agent_id,event.platform,event.account_id,event.conversation_id])
export class SocialContext {
  prompts?: PromptSettings
  constructor(readonly store:AmphoreusStore,readonly memory:MemoryStore,readonly estimate=(text:string)=>Buffer.byteLength(text,'utf8')){}
  prepare(event:GatewayEvent,mode:'heart'|'hybrid',canReceive:(event:GatewayEvent)=>boolean=()=>true):string {
    if(event.platform!=='qq'||event.metadata.message_type!=='group'||!['napcat','qq-observation','qq-debounce'].includes(event.source_kind))return ''
    const settings=this.memory.settings.socialContext
    if(!settings.enabled){this.store.setRecord('social-context-plan',event.event_id,{text:'',ids:[],mode,tokens:0});return ''}
    if(this.store.record('social-context-presented',event.event_id)){
      this.store.setRecord('social-context-plan',event.event_id,{text:'',ids:[],mode,tokens:0});return ''
    }
    const saved=this.store.record<Plan>('social-context-plan',event.event_id)
    if(saved?.mode===mode&&saved.ids.every(id=>{const source=this.store.event(id)?.event;return !!source&&canReceive(source)}))return saved.text
    const policy=resolveSocialContextPolicy(mode),db=this.memory.host.db
    const incoming=this.store.record<string[]>('main-inbox-plan',event.event_id)??[
      ...(Array.isArray(event.metadata.source_event_ids)?event.metadata.source_event_ids.filter((id):id is string=>typeof id==='string'):[]),event.event_id]
    const excluded=new Set(incoming),ids:string[]=[],parts:string[]=[]
    const topic=db.prepare(`SELECT t.id,t.data FROM amphoreus_memory t JOIN amphoreus_memory e
      ON e.agent_id=t.agent_id AND e.kind='topic_entry' AND e.data ->> '$.topic_id'=t.data ->> '$.topic_id'
      WHERE t.agent_id=? AND t.kind='topic' AND t.status='active' AND e.source ->> '$.event_id'=? LIMIT 1`).get(event.agent_id,String(event.metadata.origin_event_id??event.event_id))
    if(topic){const data=JSON.parse(String(topic.data));parts.push(promptText('social_topic',{topic_id:String(data.topic_id)},this.prompts))}
    if(policy.attachMissedSummary){
      const cutoff=db.prepare('SELECT rowid AS position FROM amphoreus_event WHERE event_id=? AND agent_id=?').get(event.event_id,event.agent_id)?.position
      if(cutoff!==undefined){
        const rows=db.prepare(`SELECT e.value FROM amphoreus_event e WHERE e.agent_id=? AND e.platform=? AND e.conversation_id=?
          AND e.value ->> '$.account_id'=? AND e.source_kind='napcat' AND e.rowid<=?
          AND NOT EXISTS(SELECT 1 FROM amphoreus_record r WHERE r.id=e.event_id AND r.kind IN ('main-inbox-seen','social-context-seen','social-context-excluded'))
          ORDER BY e.rowid LIMIT 250`).all(event.agent_id,event.platform,event.conversation_id,event.account_id,Number(cutoff))
        const missed=rows.map(row=>JSON.parse(String(row.value)) as GatewayEvent).filter(past=>{
          if(!canReceive(past)||past.metadata.qq_receive_enabled===false){this.store.setRecord('social-context-excluded',past.event_id,{reason:'source-policy'});return false}
          return !excluded.has(past.event_id)
        })
        if(missed.length){
          const available=new Set(missed.map(past=>memoryId('gateway',past.event_id)))
          const summaries=this.memory.find({kind:'topic',status:'active',limit:30,order:'recent'})
            .filter(record=>Array.isArray(record.data.source_ids)&&record.data.source_ids.length>0&&record.data.source_ids.every(id=>available.has(String(id))))
          const summary=summaries.find(record=>!this.store.record('social-topic-seen',record.id))
          if(summary){
            const text=promptText('social_summary',{topic_id:String(summary.data.topic_id),summary:JSON.stringify(summary.text)},this.prompts)
            if(this.estimate([...parts,text].join('\n'))+100<=settings.hybridBudgetTokens){
              parts.push(text)
              for(const past of missed)if((summary.data.source_ids as string[]).includes(memoryId('gateway',past.event_id)))ids.push(past.event_id)
            }
          }
          for(const past of missed){
            if(ids.includes(past.event_id))continue
            const blocks=past.content.map(block=>({type:'text',text:block.type==='text'?String(block.text??'').replace(/https?:\/\/\S+/g,'[链接]').slice(0,160)
              :block.type==='image'?`[历史图片未载入${typeof block.name==='string'&&block.name.length<=100&&!/[\r\n:/\\]/.test(block.name)?`，用 read_media 按文件名 ${block.name} 查看`:''}]`:`[${block.type}]`}))
            const line=promptText('social_excerpt',{excerpt:JSON.stringify(mainInput({...past,content:blocks}))},this.prompts)
            if(this.estimate([...parts,line].join('\n'))+100>settings.hybridBudgetTokens)break
            parts.push(line);ids.push(past.event_id)
          }
          if(ids.length)parts.unshift(promptText('social_window',{start:missed.find(past=>past.event_id===ids[0])?.timestamp??'',count:String(ids.length)},this.prompts))
          // Include header cost in the budget too. Omitted sources remain unobserved.
          if(this.estimate(parts.join('\n'))>settings.hybridBudgetTokens){parts.length=0;ids.length=0}
        }
      }
    }
    const text=parts.join('\n'),plan:Plan={text,ids,mode,tokens:this.estimate(text),...(topic?{topicVersion:String(topic.id)}:{})}
    this.store.setRecord('social-context-plan',event.event_id,plan)
    return text
  }
  text(eventId:string,canReceive:(event:GatewayEvent)=>boolean=()=>true){
    if(!this.memory.settings.socialContext.enabled)return ''
    const plan=this.store.record<Plan>('social-context-plan',eventId)
    return plan?.ids.every(id=>{const source=this.store.event(id)?.event;return !!source&&canReceive(source)})?plan.text:''
  }
  /** A rendered system section is acknowledged only when its request header is committed. */
  presented(event:GatewayEvent){
    const plan=this.store.record<Plan>('social-context-plan',event.event_id)
    if(!plan)return
    this.mark(event,plan.ids)
    this.store.setRecord('social-context-presented',event.event_id,true)
  }
  /** Only the native user/message admission callback may acknowledge this plan. */
  admit(event:GatewayEvent){
    this.mark(event,this.store.record<string[]>('main-inbox-plan',event.event_id)??[event.event_id])
    this.store.setRecord('social-context-admitted',event.event_id,true)
  }
  private mark(event:GatewayEvent,ids:string[]){
    this.store.atomic(()=>{
      let position=Number(this.store.record<{position:number}>('social-observed',key(event))?.position??0)
      for(const id of new Set(ids)){
        const row=this.memory.host.db.prepare('SELECT rowid AS position,value FROM amphoreus_event WHERE event_id=?').get(id)
        if(!row)continue
        const source=JSON.parse(String(row.value)) as GatewayEvent
        if(key(source)!==key(event))continue
        this.store.setRecord('social-context-seen',id,true);position=Math.max(position,Number(row.position))
      }
      // Querying also checks per-event admission: gaps before this position are not skipped.
      this.store.setRecord('social-observed',key(event),{position,lastAdmittedEventId:event.event_id})
    })
  }
}
export const ROLE_COMPACT_INSTRUCTION=promptText('compaction')
