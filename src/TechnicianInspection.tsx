import { Check, CircleHelp, Minus, X } from 'lucide-react';
import GateInspectionPhotos from './components/GateInspectionPhotos';
import FaultEvidenceDialog from './components/FaultEvidenceDialog';
import {useEffect,useRef,useState} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import {supabase} from './lib/supabase';
import type {TechAssignedOrder} from './lib/types';

const baseSections = [
 { title: 'Estructura y guías', controls: [['structure', 'Integridad y estructura'], ['guides', 'Guías y rodillos']] },
 { title: 'Accionamiento y tablero', controls: [['motor', 'Motor y transmisión'], ['electrical', 'Tablero eléctrico']] },
 { title: 'Seguridad', controls: [['photocells', 'Fotocélulas'], ['emergency', 'Parada de emergencia']] },
 { title: 'Pruebas de funcionamiento', controls: [['opening', 'Prueba de apertura'], ['closing', 'Prueba de cierre']] },
] as const;

const fabricSection = {
 title: 'Lona',
 controls: [['fabric_window', 'Ventana'], ['fabric_sheet', 'Lona'], ['fabric_bars', 'Barras de lona']],
} as const;

const legacyRequiredChecks = baseSections.flatMap(section => [...section.controls]);
const legacySections = [fabricSection, ...baseSections];


type Result='ok'|'fault'|'not_applicable'|'unverifiable';
type ChecklistControl = readonly [string, string];
type SavedInspection = {
 visit_id: string;
 checklist: ChecklistControl[] | null;
 extra_note: string | null;
 controls: { key: string; result: Result; note: string | null }[];
};

const resultActions = [
 { value: 'ok', text: 'OK', Icon: Check },
 { value: 'fault', text: 'Falla', Icon: X },
 { value: 'not_applicable', text: 'No aplica', Icon: Minus },
 { value: 'unverifiable', text: 'No verificable', Icon: CircleHelp },
] as const;

export default function TechnicianInspection({companyId,orderId,gateCode,gateDescription,onDone,autoStart=false,onVisitStarted,onFinished}:{companyId:string;orderId:string;gateCode:string;gateDescription?:string;onDone:()=>void;autoStart?:boolean;onVisitStarted?:(visitId:string)=>void;onFinished?:()=>void}) {
 const queryClient=useQueryClient();
 const autoStartAttempted=useRef(false);
 const [visitId,setVisitId]=useState<string|null>(null);
 const [catalog,setCatalog]=useState<ChecklistControl[]|null>(null);
 const [extraNote,setExtraNote]=useState('');
 const [savedExtraNote,setSavedExtraNote]=useState('');
 const requiredChecks = catalog ?? legacyRequiredChecks;
 const sections: readonly { title:string; controls:readonly ChecklistControl[] }[] = catalog ? [{title:'Controles del portón',controls:catalog}] : legacySections;
 const checks = catalog ?? [...legacyRequiredChecks,...fabricSection.controls];
 const [results,setResults]=useState<Record<string,Result>>({});
 const [notes,setNotes]=useState<Record<string,string>>({});
 const [busy,setBusy]=useState(false);
 const [photoBusy,setPhotoBusy]=useState(false);
 const [error,setError]=useState('');
 const [message,setMessage]=useState('');
 const [finished,setFinished]=useState(false);
 const [savedNotes,setSavedNotes]=useState<Record<string,string>>({});
 const [loading,setLoading]=useState(true);
 const [showMissing,setShowMissing]=useState(false);
 const [correction,setCorrection]=useState<{key:string;label:string;result:Result}|null>(null);
 const [reason,setReason]=useState('');
 const [fault,setFault]=useState<{key:string;label:string}|null>(null);
 const draftKey=`constelmec:inspection-draft:${orderId}`;
 useEffect(()=>{try{const raw=sessionStorage.getItem(draftKey);if(raw){const saved=JSON.parse(raw) as Record<string,string>;setNotes(n=>({...n,...saved}));}}catch{/* unavailable storage */}},[draftKey]);
 function restoreInspection(data:SavedInspection) {
  setVisitId(data.visit_id);
  onVisitStarted?.(data.visit_id);
  setCatalog(data.checklist ?? null);
  setSavedExtraNote(data.extra_note ?? '');
  const r:Record<string,Result>={};
  const n:Record<string,string>={};
  for(const control of data.controls??[]){r[control.key]=control.result;n[control.key]=control.note??'';}
  let drafts:Record<string,string>={};
  let extraDraft:string|null=null;
  try {
   drafts=JSON.parse(sessionStorage.getItem(draftKey)||'{}');
   extraDraft=sessionStorage.getItem(draftKey+':extra');
  } catch { /* Storage can be unavailable. */ }
  setExtraNote(extraDraft ?? data.extra_note ?? '');
  setResults(r);
  setNotes({...n,...drafts});
  setSavedNotes(n);
 }
 useEffect(()=>{let alive=true;void(async()=>{
  const {data,error}=await supabase!.rpc('tech_get_pilot_progress',{p_order_id:orderId});
  if(!alive)return;
  if(error)setError(error.message);
  else if(data?.visit_id)restoreInspection(data as SavedInspection);
  setLoading(false);
 })();return()=>{alive=false}},[orderId]);

 const start=async()=>{
  setBusy(true);setError('');
  try{
   const {data,error}=await supabase!.rpc('tech_start_catalog_inspection',{p_order_id:orderId});
   if(error)throw error;
   if(!data?.visit_id)throw new Error('No se pudo recuperar el checklist de la visita.');
   restoreInspection(data as SavedInspection);
  }catch(e){setError((e as Error).message)}finally{setBusy(false)}
 };
 async function saveExtraNote() {
  if(!visitId || busy)return;
  setBusy(true);setError('');
  const note=extraNote.trim();
  try{
   const {error}=await supabase!.rpc('tech_save_checklist_extra_note',{p_order_id:orderId,p_visit_id:visitId,p_note:note});
   if(error)throw error;
   setExtraNote(note);setSavedExtraNote(note);setMessage('Texto de la visita guardado.');
   try{sessionStorage.removeItem(draftKey+':extra');}catch{ /* Storage can be unavailable. */ }
  }catch(e){setError((e as Error).message)}finally{setBusy(false)}
 }

 useEffect(()=>{if(autoStart&&!loading&&!visitId&&!autoStartAttempted.current){autoStartAttempted.current=true;void start();}},[autoStart,loading,visitId]);
 const save=async(key:string,label:string,result:Result)=>{if(!visitId)return;if((notes[key]||'').length>1000){setError(`La observación de ${label} supera los 1000 caracteres. Acortala en ${(notes[key]||'').length-1000} ${(notes[key]||'').length-1000===1?'carácter':'caracteres'}.`);document.getElementById(`note-${key}`)?.focus();return;}if(results[key]==='fault'&&result!=='fault'){setCorrection({key,label,result});setReason('');setError('');return;}if(result==='fault'&&(notes[key]||'').trim().length<10){setNotes(n=>({...n,[key]:n[key]||''}));setError(`Describí la falla de ${label} con al menos 10 caracteres.`);document.getElementById(`note-${key}`)?.focus();return;}if(results[key]&&notes[key]?.trim()&&notes[key].trim().length<10){setError(`Escribí al menos 10 caracteres en la observación de ${label} para registrar el cambio.`);document.getElementById(`note-${key}`)?.focus();return;}setBusy(true);setError('');setMessage('');try{const {error}=await supabase!.rpc('tech_save_pilot_control',{p_order_id:orderId,p_visit_id:visitId,p_key:key,p_label:label,p_result:result,p_note:notes[key]||null});if(error)throw error;setResults(v=>({...v,[key]:result}));setSavedNotes(v=>({...v,[key]:notes[key]||''}));setMessage('Cambios guardados')}catch(e){const msg=(e as Error).message;setError(msg.includes('Control inválido')?'La observación supera el límite permitido de 1000 caracteres. Revisá el texto antes de guardar.':msg.includes('inspection_corrections_reason_check')?'La explicación del cambio es demasiado corta. Escribí al menos 10 caracteres.':msg)}finally{setBusy(false)}};
 const saveCorrection=async()=>{if(!visitId||!correction)return;if(reason.trim().length<10||reason.trim()===notes[correction.key]?.trim()){setError('Explicá qué hiciste para corregir la falla (mínimo 10 caracteres, diferente de la descripción de la falla).');return;}setBusy(true);setError('');try{const {error}=await supabase!.rpc('tech_save_pilot_correction',{p_order_id:orderId,p_visit_id:visitId,p_key:correction.key,p_result:correction.result,p_reason:reason.trim()});if(error)throw error;setResults(v=>({...v,[correction.key]:correction.result}));setCorrection(null);setReason('');setMessage('Corrección registrada con su motivo')}catch(e){setError((e as Error).message)}finally{setBusy(false)}};
 async function saveFault(key:string,label:string,note:string) {
  const {error}=await supabase!.rpc('tech_save_pilot_control',{
   p_order_id:orderId,p_visit_id:visitId,p_key:key,p_label:label,p_result:'fault',p_note:note,
  });
  if(error) throw error;
  setResults(current=>({...current,[key]:'fault'}));
  setNotes(current=>({...current,[key]:note}));
  setSavedNotes(current=>({...current,[key]:note}));
  try {
   const drafts=JSON.parse(sessionStorage.getItem(draftKey)||'{}');
   delete drafts[key];
   sessionStorage.setItem(draftKey,JSON.stringify(drafts));
  } catch { /* Storage can be unavailable. */ }
  setMessage('Falla guardada');
 }
 const missing=requiredChecks.filter(([key])=>!results[key]);
 const unsaved=checks.filter(([key])=>results[key] && (notes[key]||'') !== (savedNotes[key]||''));
 const invalidFaults=checks.filter(([key])=>results[key]==='fault'&&!savedNotes[key]?.trim());
 const finish=async()=>{if(!visitId)return;if(catalog&&extraNote.trim()!==savedExtraNote){setError('Guardá el texto de Otro o tarea planificada antes de finalizar.');document.getElementById('inspection-extra-task')?.focus();return;}if(missing.length||unsaved.length||invalidFaults.length){setShowMissing(true);setError(missing.length?`Faltan ${missing.length} controles por completar.`:'Hay observaciones sin guardar.');const first=missing[0]?.[0]??invalidFaults[0]?.[0]??unsaved[0]?.[0];const control=document.getElementById(`inspection-${first}`);const section=control?.closest('details');if(section)section.open=true;control?.scrollIntoView({behavior:'smooth',block:'center'});control?.focus({preventScroll:true});return;}setShowMissing(false);setBusy(true);setError('');try{const {error}=await supabase!.rpc('tech_finish_pilot_order',{p_order_id:orderId,p_visit_id:visitId});if(error)throw error;await queryClient.cancelQueries({queryKey:['my-assigned-orders']});queryClient.setQueriesData<TechAssignedOrder[]>({queryKey:['my-assigned-orders']},old=>old?.map(item=>item.service_orders?.id===orderId?{...item,service_orders:{...item.service_orders,status:'completed'}}:item));setFinished(true);onFinished?.();void queryClient.invalidateQueries({queryKey:['my-assigned-orders']});try{sessionStorage.removeItem(draftKey)}catch{/* unavailable storage */}setMessage('Mantenimiento finalizado y guardado')}catch(e){setError((e as Error).message)}finally{setBusy(false)}};
 return <section className="inspection-sheet">
  <header>
   <h3>Inspección · {gateCode}</h3>
   {gateDescription && <p>{gateDescription}</p>}
   <figure className="inspection-reference">
    <img src="/porton-rapido-referencia.webp" width={271} height={203} alt="Portón rápido amarillo de Constelmec" />
    <figcaption>Foto de referencia del catálogo Constelmec</figcaption>
   </figure>
  </header>
  <p>Registrá el estado de cada componente y sus observaciones.</p>
  {error&&<p role="alert" style={{color:'#b91c1c'}}>{error}</p>}
  {message&&<p role="status">{message}</p>}
  {loading?<p>Cargando inspección guardada…</p>:!visitId?<button type="button" disabled={busy} onClick={start}>Iniciar mantenimiento</button>:finished?<button type="button" className="work-action" onClick={onDone}>Volver a mis órdenes</button>:<>
   {correction&&<div role="dialog" aria-label="Justificar corrección" style={{border:'2px solid #c60020',padding:16,borderRadius:12,marginBottom:14,background:'#fff7f7'}}><strong>¿Qué hiciste para corregir la falla de {correction.label}?</strong><p>Descripción original: {notes[correction.key]}</p><textarea aria-label="Motivo de corrección" value={reason} onChange={e=>setReason(e.target.value)} placeholder="Ej.: Se ajustó el rodillo y se verificó el funcionamiento" maxLength={1000} rows={3} style={{width:'100%',boxSizing:'border-box',padding:10}}/><p>Escribí al menos 10 caracteres. La descripción de la falla se conservará.</p><button type="button" disabled={busy} className="work-action interaction-primary" onClick={saveCorrection}>Guardar corrección</button> <button type="button" disabled={busy} onClick={()=>setCorrection(null)}>Cancelar</button></div>}
   {fault&&<FaultEvidenceDialog companyId={companyId} orderId={orderId} visitId={visitId}
    controlKey={fault.key} label={fault.label} initialNote={notes[fault.key]||''}
    saveNote={note=>saveFault(fault.key,fault.label,note)} onClose={()=>setFault(null)}/>}
   <GateInspectionPhotos key={visitId} companyId={companyId} visitId={visitId} upload={{orderId,disabled:busy,onBusyChange:setPhotoBusy}}/>
   <p>{requiredChecks.filter(([key])=>results[key]).length} de {requiredChecks.length} controles obligatorios guardados.</p>
   {sections.map(section=><details className="inspection-group" key={section.title} open={catalog?true:undefined}>
    <summary><strong>{section.title}</strong><span>{section.controls.filter(([key])=>results[key]).length}/{section.controls.length}</span></summary>
    {section===fabricSection&&<p className="inspection-group-note">Controles complementarios para portones de lona.</p>}
    {section.controls.map(([key,label])=><div key={key} id={`inspection-${key}`} tabIndex={-1} style={{padding:'18px 0',borderBottom:'1px solid #e2e8f0',borderLeft:showMissing&&!results[key]?'4px solid #b91c1c':'4px solid transparent',paddingLeft:10,scrollMarginTop:24}}>
    <strong>{label}</strong>
    <div className="inspection-result-actions" role="group" aria-label={label}>
     {resultActions.map(({value,text,Icon})=>(
      <button key={value} type="button" data-result={value} disabled={busy||photoBusy}
       aria-pressed={results[key]===value} onClick={()=>value==='fault' ? setFault({key,label}) : void save(key,label,value)}>
       <Icon size={17} aria-hidden="true"/>{text}
      </button>
     ))}
    </div>
    {results[key]==='fault' ? (
     <p><strong>Comentario:</strong> {savedNotes[key]}</p>
    ) : <>
    <textarea id={`note-${key}`} aria-label={'Observaciones: '+label} placeholder="Observaciones del componente" value={notes[key]||''} onChange={e=>{setMessage('');setNotes(n=>{const next={...n,[key]:e.target.value};try{sessionStorage.setItem(draftKey,JSON.stringify(next))}catch{/* unavailable storage */}return next})}} rows={2} maxLength={1000} style={{width:'100%',marginTop:10,padding:12,borderRadius:9,border:'1px solid #cbd5e1',fontFamily:'inherit',boxSizing:'border-box'}}/>
    <small style={{display:'block',color:'#64748b'}}>{(notes[key]||'').length}/1000 caracteres. </small>
    {(notes[key]||'').length>1000&&<small role="alert" style={{display:'block',color:'#b91c1c'}}>Acortá la observación en {(notes[key]||'').length-1000} {(notes[key]||'').length-1000===1?'carácter':'caracteres'} antes de guardar.</small>}
    {results[key] && notes[key]!==savedNotes[key] && <button type="button" disabled={busy} className="work-action" onClick={()=>save(key,label,results[key])}>Guardar observación</button>}
    </>}
    {results[key]&&<small style={{display:'block',marginTop:8,color:'#64748b'}}>Estado guardado: {({ok:'Correcto',fault:'Falla',not_applicable:'No aplica',unverifiable:'No verificable'} as Record<Result,string>)[results[key]]}</small>}
   </div>)}
   </details>)}
   {showMissing && (missing.length>0||unsaved.length>0||invalidFaults.length>0) && <div role="alert" style={{background:'#fff7ed',border:'1px solid #fdba74',padding:12,borderRadius:10,marginBottom:12}}><strong>Antes de finalizar:</strong>{missing.length>0&&<p>Completá {missing.length} {missing.length===1?'control pendiente':'controles pendientes'}: {missing.map(([,label])=>label).join(', ')}.</p>}{invalidFaults.length>0&&<p>Describí las fallas de: {invalidFaults.map(([,label])=>label).join(', ')}.</p>}{unsaved.length>0&&<p>Guardá las observaciones de: {unsaved.map(([,label])=>label).join(', ')}.</p>}</div>}
   {catalog&&<div className="service-follow-up-form">
    <label htmlFor="inspection-extra-task">Otro (ver parte) o tarea planificada</label>
    <textarea id="inspection-extra-task" rows={4} maxLength={2000} value={extraNote} disabled={busy}
      placeholder="Describí el arreglo específico o cualquier otra tarea de esta visita."
      onChange={event=>{
       const value=event.currentTarget.value;
       setExtraNote(value);
       try{sessionStorage.setItem(draftKey+':extra',value);}catch{ /* Storage can be unavailable. */ }
      }}/>
    <button type="button" className="work-action" disabled={busy||extraNote.trim()===savedExtraNote} onClick={()=>void saveExtraNote()}>
      Guardar texto de la visita
    </button>
   </div>}
   <button className="work-action interaction-primary" type="button" disabled={busy||photoBusy||!!correction} onClick={finish}><Check size={18} aria-hidden="true"/> Finalizar mantenimiento</button>
  </>}
 </section>;
}