import {supabase} from './lib/supabase';
import TechnicianInspection from './TechnicianInspection';
import TechnicianGateScanner, {type ScannedGate} from './components/TechnicianGateScanner';
import GateHistory from './GateHistory';
import {useEffect,useMemo,useRef,useState} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import {CalendarDays,Clock3,DoorOpen,QrCode,HardHat,MapPin,ShieldAlert,Wrench} from 'lucide-react';
import {useCompanyServiceOrders,useMyTechnicianProfile,useRealGates} from './hooks/useRealData';
import type {Membership} from './lib/types';
import type {ServiceOrder} from './AdminControl';

type Props = {
  companyId: string;
  userId: string;
  membership: Membership;
};

type Section = 'orders' | 'gates' | 'qr';

type OpenInspection = { id: string; code: string; description?: string };
type RememberInspection = (inspection: OpenInspection | null) => void;

function readOpenInspection(key: string): OpenInspection | null {
  try {
    const stored = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    return typeof stored?.id === 'string' && typeof stored.code === 'string' ? stored : null;
  } catch {
    return null;
  }
}


const serviceTypeLabel: Record<string, string> = {
  preventive: 'Preventivo', corrective: 'Correctivo',
  installation: 'Instalación', emergency: 'Emergencia',
};
const statusLabel: Record<string, string> = {
  unassigned: 'Sin asignar', scheduled: 'Programado', in_progress: 'En curso',
  completed: 'Finalizado', rescheduled: 'Reprogramado', cancelled: 'Cancelado',
};

function fmtTime(iso: string) {
  return new Date(iso).toLocaleTimeString('es-AR', {hour: '2-digit', minute: '2-digit'});
}
function fmtDayHeader(iso: string) {
  return new Date(iso).toLocaleDateString('es-AR', {weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'});
}
function dayKey(iso: string) {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

function OrderCard({item,onNavigate,rememberInspection}: {item: ServiceOrder;onNavigate:()=>void;rememberInspection:RememberInspection}) {
  const [inspect,setInspect]=useState(false);
  const [showHistory,setShowHistory]=useState(false);
  const [activeVisitId,setActiveVisitId]=useState<string|null>(null);
  const [inspDone,setInspDone]=useState(false);

  // Heartbeat lives here — survives TechnicianInspection being hidden/shown
  useEffect(()=>{
    if(!activeVisitId||inspDone)return;
    let live=true;
    const beat=async()=>{const{error}=await supabase!.rpc('tech_live_heartbeat',{p_order_id:item.id,p_visit_id:activeVisitId});if(error&&live)console.warn('Heartbeat failed:',error.message);};
    void beat();
    const timer=window.setInterval(()=>{void beat();},30000);
    return()=>{live=false;window.clearInterval(timer);};
  },[activeVisitId,inspDone,item.id]);
  return (
    <div className={`tech-order-card tech-order-card--${item.status}`}>
      <div className="tech-order-top">
        <span className={'adm-status ' + item.status}>{statusLabel[item.status] ?? item.status}</span>
      </div>
      <div className="tech-order-type">
        <Wrench size={14}/>{serviceTypeLabel[item.service_type] ?? item.service_type}
      </div>
      <div className="tech-order-meta">
        <span><Clock3 size={13}/>{fmtTime(item.scheduled_start)} – {fmtTime(item.scheduled_end)}</span>
        {item.facilities && <span><MapPin size={13}/>{item.facilities.name}</span>}
        {item.gates && <span><DoorOpen size={13}/>{item.gates.code} · {item.gates.description}</span>}
      </div>
      <p className="tech-order-identifier">Orden #{item.id.slice(0,8)}</p>
      {item.notes && <p className="tech-order-notes">{item.notes}</p>}
      {item.status !== 'completed' && item.status !== 'cancelled' && <button type="button" onClick={()=>setInspect(v=>!v)} style={{marginTop:12,padding:'12px 18px',borderRadius:9,background:'#c60020',color:'white',fontWeight:700,border:0}}>{inspect?'Ocultar chequeo':'Iniciar chequeo'}</button>}
      {item.status === 'completed' && <p className="tech-order-notes">Mantenimiento finalizado.</p>}
      {item.gate_id && <button type="button" onClick={()=>setShowHistory(v=>!v)} style={{marginTop:10,padding:12,borderRadius:9,border:'1px solid #cbd5e1',background:'white'}}>{showHistory?'Cerrar historial':'Ver historial del portón'}</button>}
      {showHistory && item.gate_id && <GateHistory companyId={item.company_id} gateId={item.gate_id} orderId={item.status==='completed'?item.id:undefined}/>}
      {inspect && <TechnicianInspection companyId={item.company_id} orderId={item.id} gateCode={item.gates?.code ?? 'Portón'} gateDescription={item.gates?.description} onVisitStarted={visitId=>{setActiveVisitId(visitId);rememberInspection({id:item.id,code:item.gates?.code ?? 'Portón',description:item.gates?.description});}} onFinished={()=>{setInspDone(true);rememberInspection(null);}} onDone={()=>{setInspect(false);onNavigate()}}/>}
    </div>
  );
}

function OrdersSection({companyId, userId,onNavigate,rememberInspection}: {companyId: string; userId: string;onNavigate:()=>void;rememberInspection:RememberInspection}) {
  const profileQ = useMyTechnicianProfile(userId, companyId);
  const ordersQ  = useCompanyServiceOrders(companyId);


  if (profileQ.isLoading || ordersQ.isLoading) {
    return <p className="cust-empty">Cargando órdenes…</p>;
  }

  if (profileQ.error) return (
    <p className="cust-error"><ShieldAlert size={15}/>{(profileQ.error as Error).message}</p>
  );
  if (ordersQ.error) return (
    <p className="cust-error"><ShieldAlert size={15}/>{(ordersQ.error as Error).message}</p>
  );

  if (!profileQ.data) return (
    <div className="tech-no-profile">
      <HardHat size={34}/>
      <h2>Sin perfil técnico</h2>
      <p>Tu usuario no tiene un perfil de técnico asociado. Contactá al administrador de tu empresa.</p>
    </div>
  );

  const orders = ordersQ.data ?? [];
  const active = orders.filter(o => o.status !== 'cancelled');

  if (active.length === 0) return (
    <div className="tech-no-profile">
      <CalendarDays size={34}/>
      <h2>Sin mantenimientos registrados</h2>
      <p>Iniciá un mantenimiento desde la pestaña de portones; también aparecerán aquí los trabajos finalizados.</p>
    </div>
  );

  // Group active orders by day
  const byDay: Record<string, ServiceOrder[]> = {};
  for (const item of active) {
    const key = dayKey(item.scheduled_start);
    if (!byDay[key]) byDay[key] = [];
    byDay[key].push(item);
  }
  const days = Object.keys(byDay).sort();

  return (
    <>
      <p className="tech-profile-name">
        <HardHat size={16}/>{profileQ.data.first_name} {profileQ.data.last_name}
        {profileQ.data.specialty ? ` · ${profileQ.data.specialty}` : ''}
      </p>
      {days.map(day => (
        <div key={day} className="tech-day-group">
          <div className="tech-day-header">{fmtDayHeader(day + 'T12:00:00')}</div>
          {byDay[day]
            .sort((a, b) => a.scheduled_start.localeCompare(b.scheduled_start))
            .map(item => <OrderCard key={item.id} item={item} onNavigate={onNavigate} rememberInspection={rememberInspection}/>)}
        </div>
      ))}
    </>
  );
}

function GatesSection({companyId, onNavigate, scannedGate, resume, rememberInspection}: {companyId: string; onNavigate:()=>void; scannedGate:ScannedGate|null; resume:OpenInspection|null; rememberInspection:RememberInspection}) {
  const queryClient=useQueryClient();
  const [selected,setSelected]=useState<OpenInspection|null>(null);
  const [restoring,setRestoring]=useState(resume);
  const [pendingGate,setPendingGate]=useState<{id:string;code:string;description?:string;facilityName?:string}|null>(scannedGate);
  const confirmationRef = useRef<HTMLDialogElement>(null);
  const [historyGate,setHistoryGate]=useState<string|null>(null);
  const [busy,setBusy]=useState<string|null>(null);
  const [error,setError]=useState('');
  const [activeVisitId,setActiveVisitId]=useState<string|null>(null);
  const [inspDone,setInspDone]=useState(false);

  // Heartbeat for spontaneous orders — survives section nav hiding the checklist
  useEffect(()=>{
    if(!activeVisitId||inspDone||!selected?.id)return;
    let live=true;
    const beat=async()=>{const{error}=await supabase!.rpc('tech_live_heartbeat',{p_order_id:selected.id,p_visit_id:activeVisitId});if(error&&live)console.warn('Heartbeat failed:',error.message);};
    void beat();
    const timer=window.setInterval(()=>{void beat();},30000);
    return()=>{live=false;window.clearInterval(timer);};
  },[activeVisitId,inspDone,selected?.id]);
  const startGate=async (gate:{id:string;code:string;description?:string})=>{setBusy(gate.id);setError('');try{const {data,error}=await supabase!.rpc('tech_create_spontaneous_order',{p_gate_id:gate.id,p_service_type:'preventive'});if(error)throw error;const inspection={id:data as string,code:gate.code,description:gate.description};rememberInspection(inspection);setSelected(inspection);void queryClient.invalidateQueries({queryKey:['company-service-orders',companyId]});setPendingGate(null);}catch(e){setError((e as Error).message)}finally{setBusy(null)}};
  const gatesQ = useRealGates(companyId);
  const ordersQ  = useCompanyServiceOrders(companyId);
  const loading = gatesQ.isLoading || ordersQ.isLoading;
  useEffect(() => {
    if (!restoring || !ordersQ.isSuccess || ordersQ.isFetching) return;
    const order = ordersQ.data.find(item => item.id === restoring.id);
    if (order && (order.status === 'in_progress' || order.status === 'scheduled')) {
      setSelected(restoring);
    } else {
      rememberInspection(null);
    }
    setRestoring(null);
  }, [restoring, ordersQ.isSuccess, ordersQ.isFetching, ordersQ.data, rememberInspection]);

  useEffect(() => {
    const dialog = confirmationRef.current;
    if (pendingGate && !selected && !loading && dialog && !dialog.open) dialog.showModal();
  }, [pendingGate, selected, loading]);
  // Map gateId → orderId for active in_progress orders (used to show "Continuar" button)
  const activeGateOrders = useMemo(()=>{
    const m = new Map<string,string>();
    for (const item of ordersQ.data ?? []) {
      if (item.status==='in_progress' && item.gate_id)
        m.set(item.gate_id, item.id);
    }
    return m;
  },[ordersQ.data]);
  const stateLabel: Record<string,string> = {operational:'Operativo',with_observations:'Con observaciones',observations:'Con observaciones',out_of_service:'Fuera de servicio'};
  const stateClass: Record<string,string> = {operational:'operational',with_observations:'in_progress',out_of_service:'unassigned'};
  if (restoring) {
    return ordersQ.isError
      ? <p role="alert">No se pudo recuperar la inspección. <button type="button" onClick={() => void ordersQ.refetch()}>Reintentar</button></p>
      : <p role="status">Recuperando inspección en curso…</p>;
  }
  if (loading) return <p className="cust-empty">Cargando portones…</p>;
  const gates = gatesQ.data ?? [];
  if (gates.length === 0 && !pendingGate && !selected) return <p className="cust-empty">No hay portones registrados.</p>;
  return (
    <div className="tech-gates-list">
      <p>Seleccioná cualquier portón de tu empresa para comenzar un mantenimiento sin orden previa.</p>
      {!selected && pendingGate && (
        <dialog
          ref={confirmationRef}
          className="tech-start-dialog"
          aria-labelledby="tech-start-title"
          aria-describedby="tech-start-description"
          onCancel={event => {
            event.preventDefault();
            if (!busy) {
              setError('');
              setPendingGate(null);
            }
          }}
        >
          <h2 id="tech-start-title">¿Querés iniciar el mantenimiento?</h2>
          <p id="tech-start-description">
            <strong>Portón {pendingGate.code}</strong>
            {pendingGate.description && ' · ' + pendingGate.description}
            {pendingGate.facilityName && ' · ' + pendingGate.facilityName}
          </p>
          {error && <p role="alert" className="cust-error">{error}</p>}
          <div className="tech-start-dialog-actions">
            <button type="button" autoFocus disabled={!!busy} onClick={() => {
              setError('');
              setPendingGate(null);
            }}>Cancelar</button>
            <button type="button" disabled={!!busy} onClick={() => void startGate(pendingGate)}>
              {busy ? 'Iniciando…' : 'Sí, comenzar'}
            </button>
          </div>
        </dialog>
      )}
      {selected && <TechnicianInspection companyId={companyId} autoStart key={selected.id} orderId={selected.id} gateCode={selected.code} gateDescription={selected.description} onVisitStarted={visitId=>{setActiveVisitId(visitId);rememberInspection(selected);}} onFinished={()=>{setInspDone(true);rememberInspection(null);}} onDone={()=>{setSelected(null);setActiveVisitId(null);setInspDone(false);onNavigate()}}/>}
      {!selected && gates.map(g => (
        <div key={g.id} className="tech-gate-row tech-gate-row--action" style={{display:'flex',flexWrap:'wrap',gap:10,alignItems:'center'}}>
          <DoorOpen size={18}/>
          <div>
            <strong>{g.code} · {g.description}</strong>
            <span>{g.facilities?.name ?? 'Sin instalación'}</span>
          </div>
          <button type="button" onClick={()=>setHistoryGate(historyGate===g.id?null:g.id)} style={{padding:'10px 12px',borderRadius:9,border:'1px solid #cbd5e1',background:'#fff',color:'#14263e',fontWeight:700,flexShrink:0}}>{historyGate===g.id?'Cerrar historial':'Ver historial'}</button>
          <button className="tech-gate-start" style={{position:'static',flexShrink:0}} type="button" disabled={!!busy} onClick={()=>{const activeId=activeGateOrders.get(g.id);if(activeId){const inspection={id:activeId,code:g.code,description:g.description};rememberInspection(inspection);setSelected(inspection);}else{setPendingGate({id:g.id,code:g.code,description:g.description,facilityName:g.facilities?.name});}}}>{busy===g.id?'Cargando…':activeGateOrders.has(g.id)?'Continuar inspección':'Iniciar mantenimiento'}</button>
          {historyGate===g.id&&<div style={{width:'100%',flexBasis:'100%'}}><GateHistory companyId={companyId} gateId={g.id}/></div>}
          <span className={`adm-status ${stateClass[g.operational_state] ?? ''}`}>
            {stateLabel[g.operational_state] ?? g.operational_state}
          </span>
        </div>
      ))}
    </div>
  );
}

export default function TechnicianPortal({companyId, userId, membership}: Props) {
  const [section, setSection] = useState<Section>('gates');
  const inspectionKey = `constelmec:active-inspection:${userId}:${companyId}`;
  const [resume, setResume] = useState(() => readOpenInspection(inspectionKey));
  const rememberInspection: RememberInspection = inspection => {
    try {
      if (inspection) sessionStorage.setItem(inspectionKey, JSON.stringify(inspection));
      else sessionStorage.removeItem(inspectionKey);
    } catch {
      // The current inspection stays open when storage is unavailable.
    }
  };

  const [scannedGate,setScannedGate]=useState<ScannedGate|null>(null);
  const queryClient=useQueryClient();
  const navigateOrders=async()=>{await queryClient.invalidateQueries({queryKey:['company-service-orders',companyId]});setScannedGate(null);setSection('orders');};
  const companyName = membership.companies?.name ?? 'Empresa';

  const navItems = [
    {key: 'orders', label: 'Mis órdenes', icon: CalendarDays},
    {key: 'qr', label: 'Escanear QR', icon: QrCode},
    {key: 'gates', label: 'Portones', icon: DoorOpen},
  ] as const;

  return (
    <div className="cust-shell tech-portal-with-dock">
      <div className="cust-company"><HardHat size={20}/><span>{companyName} · Técnico</span></div>
      {section === 'orders' && <OrdersSection companyId={companyId} userId={userId} rememberInspection={rememberInspection} onNavigate={()=>{void navigateOrders()}}/>}
      {section === 'gates' && <GatesSection companyId={companyId} scannedGate={scannedGate} resume={resume} rememberInspection={rememberInspection} onNavigate={()=>{void navigateOrders()}}/>}
      {section === 'qr' && <TechnicianGateScanner companyId={companyId} onGate={gate=>{
        setScannedGate(gate);
        setSection('gates');
      }}/>}
      <nav className="tech-bottom-dock" aria-label="Portal técnico">
        {navItems.map(({key, label, icon: Icon}) => (
          <button key={key} type="button" aria-current={section===key?'page':undefined}
            onClick={()=>{if(section!==key)setResume(null);setScannedGate(null);setSection(key);}}>
            <Icon size={20} aria-hidden="true"/>{label}
          </button>
        ))}
      </nav>
    </div>
  );
}
