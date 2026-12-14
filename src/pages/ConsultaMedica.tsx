import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Mic, Square, Send, Loader2, Stethoscope, UserRound, AlertTriangle, Sparkles, Trash2, Download,
  RotateCcw, Pencil, Check, X, ClipboardList, MessageCircleQuestion, ShieldAlert, Keyboard, Info,
} from 'lucide-react'
import { useSpecialKeyboard, SpecialKeyboardPanel, SpecialKeyboardToggle } from '../components/SpecialKeyboard'
import { useAudioRecorder } from '../hooks/useAudioRecorder'
import { apiErr, apiFetch } from '../api'
import { EscucharFrase, EscucharSintetica } from './Traductor'

// Consulta asistida (EXPERIMENTAL): bitácora médico ↔ paciente con traducción en ambos sentidos,
// síntomas extraídos y conclusión alterna. La bitácora vive solo en este navegador.

// ── Tipos ─────────────────────────────────────────────────────────────────────

interface Lengua { id: number; codigo: string; nombre: string }

interface Item { termino: string; termino_es: string; confianza?: number; probabilidad: number; verificado?: boolean; mejor_coincidencia: boolean }
interface Verif {
  estado: string
  traduccion_final: string | null
  confianza: number | null
  compuesta_honesta?: { frase: string; huecos: string[]; piezas_audio: string[]; segmentos: { tipo: string; verificado?: boolean }[] } | null
}
interface TradLike { resultados?: Item[]; verificacion?: Verif | null; advertencia?: string }

type Rol = 'paciente' | 'medico'
interface Turno {
  id: string
  rol: Rol
  via: 'voz' | 'texto'
  hora: string
  estado: 'procesando' | 'ok' | 'error'
  original: string            // lo que se dijo: en la lengua (paciente) o en español (médico)
  traducido: string           // al español (paciente) o a la lengua (médico)
  confianza: number | null
  porVerificar: boolean
  huecos: string[]
  piezasAudio: string[]
  alternativas?: string[]
  corregido?: boolean
  error?: string
}

interface Sintoma {
  clave: string; etiqueta: string; categoria: string; alarma: boolean
  estado: 'referido' | 'observado' | 'negado'
  duracion: string | null; intensidad: string | null; turnos: string[]; evidencia: string[]
}
interface Conclusion {
  resumen: string; motivo_consulta: string
  hipotesis: { condicion: string; por_que: string; probabilidad: 'alta' | 'media' | 'baja' }[]
  signos_alarma: string[]; preguntas_sugeridas: string[]; recomendacion_general: string
  dudas_traduccion: string; modelo: string | null; aviso: string
}
interface Analisis {
  sintomas: Sintoma[]; alarmas: string[]; preguntas_sugeridas: string[]; aviso: string
  conclusion_estado: 'ok' | 'no_disponible' | 'sin_datos' | 'omitida'; conclusion: Conclusion | null
}

// Web Speech API (dictado en español del navegador). No viene en los tipos de TS.
interface SRResult { isFinal: boolean; 0: { transcript: string } }
interface SREvent { resultIndex: number; results: ArrayLike<SRResult> }
interface SR {
  lang: string; interimResults: boolean; continuous: boolean
  onresult: ((e: SREvent) => void) | null; onend: (() => void) | null; onerror: ((e: { error: string }) => void) | null
  start: () => void; stop: () => void
}
type SRCtor = new () => SR
const SpeechRec: SRCtor | undefined = (window as unknown as { SpeechRecognition?: SRCtor; webkitSpeechRecognition?: SRCtor }).SpeechRecognition
  ?? (window as unknown as { webkitSpeechRecognition?: SRCtor }).webkitSpeechRecognition

const STORAGE = 'sayta_consulta_medica_v1'
const ESTADO_TXT: Record<Sintoma['estado'], string> = { referido: 'lo refiere', observado: 'observado', negado: 'lo niega' }

// ── Utilidades ────────────────────────────────────────────────────────────────

const nuevoId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const ahora = () => new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' })

/** El mejor texto traducido de una respuesta del traductor, con su confianza y si hay piezas por verificar. */
function extraer(data: TradLike, haciaLengua: boolean) {
  const resultados = Array.isArray(data.resultados) ? data.resultados : []
  const best = resultados.find(r => r.mejor_coincidencia) ?? resultados[0]
  const v = data.verificacion
  let texto = ''
  if (v?.traduccion_final && ['confirmada', 'ajustada', 'compuesta'].includes(v.estado)) texto = v.traduccion_final
  else if (v?.compuesta_honesta?.frase) texto = v.compuesta_honesta.frase
  else if (best) texto = haciaLengua ? best.termino : best.termino_es
  return {
    traducido: texto,
    confianza: v?.confianza ?? best?.confianza ?? best?.probabilidad ?? null,
    porVerificar: best?.verificado === false || !!v?.compuesta_honesta?.segmentos?.some(s => s.tipo === 'pieza' && s.verificado === false),
    huecos: v?.compuesta_honesta?.huecos ?? [],
    piezasAudio: v?.compuesta_honesta?.piezas_audio ?? [],
  }
}

const textoEs = (t: Turno) => (t.rol === 'paciente' ? t.traducido : t.original)

function cargar(): { lenguaId: number | null; turnos: Turno[]; conclusion: Conclusion | null; conclusionN: number } {
  try {
    const d = JSON.parse(localStorage.getItem(STORAGE) ?? '{}')
    const turnos: Turno[] = Array.isArray(d.turnos) ? d.turnos : []
    return {
      lenguaId: typeof d.lenguaId === 'number' ? d.lenguaId : null,
      // Lo que quedó «procesando» al cerrar la pestaña ya no va a llegar.
      turnos: turnos.map(t => (t.estado === 'procesando' ? { ...t, estado: 'error', error: 'Se interrumpió al cerrar la página.' } : t)),
      conclusion: d.conclusion ?? null,
      conclusionN: typeof d.conclusionN === 'number' ? d.conclusionN : 0,
    }
  } catch { return { lenguaId: null, turnos: [], conclusion: null, conclusionN: 0 } }
}

// ── Burbuja de la bitácora ────────────────────────────────────────────────────

function Burbuja({ t, lengua, langName, onEditar, onBorrar, onReintentar }: {
  t: Turno; lengua: string; langName: string
  onEditar: (id: string, texto: string) => void; onBorrar: (id: string) => void; onReintentar: (id: string) => void
}) {
  const [editando, setEditando] = useState(false)
  const editable = t.rol === 'paciente' ? t.traducido : t.original
  const [borrador, setBorrador] = useState(editable)
  useEffect(() => { if (!editando) setBorrador(editable) }, [editable, editando])
  const esPaciente = t.rol === 'paciente'
  const dudosa = t.confianza !== null && t.confianza < 50 && !t.corregido

  return (
    <li className={`cm-turno cm-turno--${t.rol}`}>
      <div className="cm-avatar" aria-hidden="true">{esPaciente ? <UserRound size={16} /> : <Stethoscope size={16} />}</div>
      <div className="cm-burbuja">
        <div className="cm-burbuja-head">
          <span className="cm-quien">{esPaciente ? `Paciente · ${langName}` : 'Personal de salud · Español'}</span>
          <span className="cm-hora">{t.via === 'voz' ? '🎙 ' : ''}{t.hora}</span>
        </div>

        {t.estado === 'procesando' && (
          <p className="cm-procesando"><Loader2 size={14} className="spin" /> {t.via === 'voz' ? 'Transcribiendo y traduciendo…' : 'Traduciendo…'}</p>
        )}
        {t.estado === 'error' && (
          <div className="cm-error">
            <AlertTriangle size={14} /> {t.error || 'No se pudo traducir.'}
            {t.original && <button type="button" className="cm-link" onClick={() => onReintentar(t.id)}><RotateCcw size={13} /> Reintentar</button>}
          </div>
        )}

        {t.original && (
          <p className={`cm-original${esPaciente ? ' cm-original--lengua' : ''}`} lang={esPaciente ? undefined : 'es'}>{t.original}</p>
        )}

        {t.estado === 'ok' && (
          <div className="cm-traduccion">
            <span className="cm-traduccion-label">{esPaciente ? 'En español' : `En ${langName}`}{t.corregido ? ' · corregido a mano' : ''}</span>
            {editando ? (
              <div className="cm-editar">
                <textarea value={borrador} onChange={e => setBorrador(e.target.value)} rows={2}
                  aria-label={esPaciente ? 'Corregir la traducción al español' : 'Corregir lo que dijo el médico'} />
                <button type="button" className="cm-icon" aria-label="Guardar" onClick={() => { onEditar(t.id, borrador); setEditando(false) }}><Check size={15} /></button>
                <button type="button" className="cm-icon" aria-label="Cancelar" onClick={() => setEditando(false)}><X size={15} /></button>
              </div>
            ) : (
              <p className={`cm-traducido${esPaciente ? '' : ' cm-traducido--lengua'}`}>{t.traducido || <em>Sin traducción en el glosario</em>}</p>
            )}
            <div className="cm-meta">
              {t.confianza !== null && !t.corregido && (
                <span className={`cm-conf${dudosa ? ' is-baja' : ''}`}>confianza {Math.round(t.confianza)}/100</span>
              )}
              {dudosa && <span className="cm-flag cm-flag--warn">confirme con el paciente</span>}
              {t.porVerificar && !t.corregido && <span className="cm-flag">⚠ términos por verificar</span>}
              {t.huecos.length > 0 && <span className="cm-flag cm-flag--warn">sin equivalente: «{t.huecos.join('», «')}»</span>}
              {!esPaciente && t.piezasAudio.length > 0 && <EscucharFrase piezas={t.piezasAudio} lengua={lengua} />}
              {!esPaciente && t.traducido && <EscucharSintetica texto={t.traducido} lengua={lengua} />}
              <span className="cm-acciones">
                {!editando && <button type="button" className="cm-icon" title={esPaciente ? 'Corregir la traducción' : 'Corregir y volver a traducir'} aria-label="Editar" onClick={() => setEditando(true)}><Pencil size={13} /></button>}
                <button type="button" className="cm-icon" title="Quitar de la bitácora" aria-label="Quitar de la bitácora" onClick={() => onBorrar(t.id)}><Trash2 size={13} /></button>
              </span>
            </div>
            {t.alternativas && t.alternativas.length > 1 && (
              <details className="cm-alts"><summary>Otras transcripciones posibles ({t.alternativas.length})</summary>
                <ol>{t.alternativas.map((a, i) => <li key={i}>{a}</li>)}</ol></details>
            )}
          </div>
        )}
      </div>
    </li>
  )
}

// ── Página ────────────────────────────────────────────────────────────────────

export default function ConsultaMedica() {
  const inicial = useMemo(cargar, [])
  const [lenguas, setLenguas] = useState<Lengua[]>([])
  const [lenguaId, setLenguaId] = useState<number | null>(inicial.lenguaId)
  const [turnos, setTurnos] = useState<Turno[]>(inicial.turnos)
  const [analisis, setAnalisis] = useState<Analisis | null>(null)
  const [conclusion, setConclusion] = useState<Conclusion | null>(inicial.conclusion)
  const [conclusionN, setConclusionN] = useState(inicial.conclusionN)   // turnos que había al generarla
  const [conclEstado, setConclEstado] = useState<'' | 'cargando' | 'no_disponible' | 'sin_datos' | 'error'>('')
  const [textoPaciente, setTextoPaciente] = useState('')
  const [textoMedico, setTextoMedico] = useState('')
  const [dictando, setDictando] = useState(false)
  const [errorMic, setErrorMic] = useState('')
  const [liveText, setLiveText] = useState('')
  const [panel, setPanel] = useState<'sintomas' | 'conclusion'>('sintomas')

  const lengua = lenguas.find(l => l.id === lenguaId) ?? null
  const langName = lengua?.nombre ?? 'lengua indígena'
  const listaRef = useRef<HTMLOListElement>(null)
  const pacienteRef = useRef<HTMLTextAreaElement>(null)
  const kb = useSpecialKeyboard(pacienteRef, textoPaciente, setTextoPaciente)

  // Lenguas
  useEffect(() => {
    apiFetch('/terminos/lenguas/?page_size=50').then(d => {
      const raw = Array.isArray(d) ? d : (d as { results?: unknown }).results ?? d
      const list: Lengua[] = Array.isArray(raw) ? raw : []
      setLenguas(list)
      setLenguaId(prev => (prev && list.some(l => l.id === prev) ? prev : list[0]?.id ?? null))
    }).catch(() => {})
  }, [])

  // Persistencia local (nunca en el servidor)
  useEffect(() => {
    localStorage.setItem(STORAGE, JSON.stringify({ lenguaId, turnos, conclusion, conclusionN }))
  }, [lenguaId, turnos, conclusion, conclusionN])

  const actualizar = useCallback((id: string, cambios: Partial<Turno>) => {
    setTurnos(ts => ts.map(t => (t.id === id ? { ...t, ...cambios } : t)))
  }, [])

  // Análisis determinista: se recalcula solo cuando cambia lo ya traducido
  const listos = turnos.filter(t => t.estado === 'ok')
  const firma = listos.map(t => `${t.id}:${t.rol}:${textoEs(t)}`).join('\n')
  useEffect(() => {
    if (!listos.length) { setAnalisis(null); return }
    const h = window.setTimeout(() => {
      apiFetch('/traduccion/consulta/analizar/', {
        method: 'POST',
        body: JSON.stringify({ turnos: listos.map(t => ({ id: t.id, rol: t.rol, texto_es: textoEs(t), texto_original: t.rol === 'paciente' ? t.original : '' })) }),
      }).then(d => setAnalisis(d as Analisis)).catch(() => {})
    }, 400)
    return () => window.clearTimeout(h)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firma])

  // ── Envíos ──────────────────────────────────────────────────────────────────

  const traducirTexto = useCallback(async (id: string, texto: string, rol: Rol) => {
    if (!lenguaId) return
    const haciaLengua = rol === 'medico'
    try {
      const d = await apiFetch('/traduccion/traducir/', {
        method: 'POST', body: JSON.stringify({ texto, lengua_id: lenguaId, direccion: haciaLengua ? 'es_a_lengua' : 'lengua_a_es' }),
      }) as TradLike
      actualizar(id, { estado: 'ok', error: undefined, corregido: false, ...extraer(d, haciaLengua) })
    } catch (e) {
      actualizar(id, { estado: 'error', error: apiErr(e, 'No se pudo traducir.') })
    }
  }, [lenguaId, actualizar])

  const enviarTexto = useCallback((rol: Rol, texto: string, via: Turno['via'] = 'texto') => {
    const limpio = texto.trim()
    if (!limpio || !lenguaId) return
    const id = nuevoId()
    setTurnos(ts => [...ts, { id, rol, via, hora: ahora(), estado: 'procesando', original: limpio, traducido: '', confianza: null, porVerificar: false, huecos: [], piezasAudio: [] }])
    void traducirTexto(id, limpio, rol)
  }, [lenguaId, traducirTexto])

  // Paciente: grabar en la lengua → transcribir y traducir
  const liveLengua = useRef<number | null>(null)
  liveLengua.current = lenguaId
  const liveBusy = useRef(false)
  const rec = useAudioRecorder({
    intervalMs: 2500, maxSeconds: 30,
    onChunk: async (blob) => {
      if (liveBusy.current || !liveLengua.current) return
      liveBusy.current = true
      try {
        const fd = new FormData()
        fd.append('lengua_id', String(liveLengua.current)); fd.append('parcial', '1')
        fd.append('audio', new File([blob], 'parcial.wav', { type: 'audio/wav' }))
        const d = await apiFetch('/entrenamiento/transcribir/?parcial=1', { method: 'POST', body: fd }) as { transcripcion?: string }
        if (d.transcripcion) setLiveText(d.transcripcion)
      } catch { /* el siguiente trozo lo vuelve a intentar */ }
      finally { liveBusy.current = false }
    },
  })

  useEffect(() => {
    const el = listaRef.current
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }, [turnos, liveText, rec.isRecording])

  const enviarAudioPaciente = useCallback(async (file: File) => {
    if (!lenguaId) return
    const id = nuevoId()
    setTurnos(ts => [...ts, { id, rol: 'paciente', via: 'voz', hora: ahora(), estado: 'procesando', original: '', traducido: '', confianza: null, porVerificar: false, huecos: [], piezasAudio: [] }])
    try {
      const fd = new FormData()
      fd.append('lengua_id', String(lenguaId)); fd.append('audio', file); fd.append('direccion', 'lengua_a_es')
      const d = await apiFetch('/entrenamiento/transcribir-y-traducir/', { method: 'POST', body: fd }) as {
        transcripcion?: string; transcripciones_alternativas?: string[]; error?: string; traduccion?: TradLike
      }
      if (d.error || !d.transcripcion) {
        actualizar(id, { estado: 'error', original: d.transcripcion ?? '', error: d.error || 'No se entendió el audio. Intente de nuevo, más cerca del micrófono.' })
        return
      }
      actualizar(id, {
        estado: 'ok', original: d.transcripcion, alternativas: d.transcripciones_alternativas,
        ...extraer(d.traduccion ?? {}, false),
      })
    } catch (e) {
      actualizar(id, { estado: 'error', error: apiErr(e, 'No se pudo transcribir el audio.') })
    }
  }, [lenguaId, actualizar])

  const prevRec = useRef(false)
  useEffect(() => {
    if (prevRec.current && !rec.isRecording && rec.audioFile) {
      setLiveText('')
      void enviarAudioPaciente(rec.audioFile)
      rec.clearAudio()
    }
    if (rec.isRecording) setLiveText('')
    prevRec.current = rec.isRecording
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rec.isRecording, rec.audioFile])

  // Médico: dictado en español con el reconocedor del navegador
  const srRef = useRef<SR | null>(null)
  const dictadoRef = useRef('')
  const dictar = () => {
    if (!SpeechRec) return
    if (dictando) { srRef.current?.stop(); return }
    setErrorMic('')
    const sr = new SpeechRec()
    sr.lang = 'es-CO'; sr.interimResults = true; sr.continuous = false
    dictadoRef.current = ''
    sr.onresult = (e) => {
      let final = '', parcial = ''
      for (let i = 0; i < e.results.length; i++) {
        const r = e.results[i]
        if (r.isFinal) final += r[0].transcript; else parcial += r[0].transcript
      }
      dictadoRef.current = final
      setTextoMedico((final + ' ' + parcial).trim())
    }
    sr.onerror = (e) => { if (e.error !== 'no-speech' && e.error !== 'aborted') setErrorMic('No se pudo usar el micrófono para el dictado.') }
    sr.onend = () => {
      setDictando(false)
      const dicho = dictadoRef.current.trim()
      if (dicho) { enviarTexto('medico', dicho, 'voz'); setTextoMedico('') }
    }
    srRef.current = sr
    try { sr.start(); setDictando(true) } catch { setErrorMic('No se pudo iniciar el dictado.') }
  }
  useEffect(() => () => srRef.current?.stop(), [])

  // ── Edición de la bitácora ──────────────────────────────────────────────────

  const editar = (id: string, texto: string) => {
    const t = turnos.find(x => x.id === id)
    const limpio = texto.trim()
    if (!t || !limpio) return
    if (t.rol === 'paciente') {
      actualizar(id, { traducido: limpio, corregido: true })
    } else {
      actualizar(id, { original: limpio, estado: 'procesando', traducido: '' })
      void traducirTexto(id, limpio, 'medico')
    }
  }
  const borrar = (id: string) => setTurnos(ts => ts.filter(t => t.id !== id))
  const reintentar = (id: string) => {
    const t = turnos.find(x => x.id === id)
    if (!t?.original) return
    actualizar(id, { estado: 'procesando', error: undefined })
    void traducirTexto(id, t.original, t.rol)
  }

  const nuevaConsulta = () => {
    if (turnos.length && !window.confirm('¿Empezar una consulta nueva? Se borrará esta bitácora de este navegador. Puede exportarla antes.')) return
    setTurnos([]); setAnalisis(null); setConclusion(null); setConclusionN(0); setConclEstado(''); setTextoMedico(''); setTextoPaciente('')
  }

  // ── Conclusión alterna (LLM) ────────────────────────────────────────────────

  const generarConclusion = async () => {
    if (!listos.length) return
    setPanel('conclusion'); setConclEstado('cargando')
    try {
      const d = await apiFetch('/traduccion/consulta/analizar/', {
        method: 'POST',
        body: JSON.stringify({
          conclusion: true, lengua: langName,
          turnos: listos.map(t => ({ id: t.id, rol: t.rol, texto_es: textoEs(t), texto_original: t.rol === 'paciente' ? t.original : '' })),
        }),
      }) as Analisis
      setAnalisis(d)
      if (d.conclusion_estado === 'ok' && d.conclusion) { setConclusion(d.conclusion); setConclusionN(listos.length); setConclEstado('') }
      else setConclEstado(d.conclusion_estado === 'sin_datos' ? 'sin_datos' : 'no_disponible')
    } catch { setConclEstado('error') }
  }
  const conclusionVieja = !!conclusion && listos.length !== conclusionN

  // ── Exportar ────────────────────────────────────────────────────────────────

  const exportar = () => {
    const l: string[] = [`SAYTA — Consulta asistida (experimental)`, `Fecha: ${new Date().toLocaleString('es-CO')}`, `Lengua del paciente: ${langName}`, '', 'BITÁCORA']
    for (const t of turnos.filter(x => x.estado === 'ok')) {
      if (t.rol === 'paciente') l.push(`[${t.hora}] Paciente (${langName}): ${t.original}`, `        → Español${t.corregido ? ' (corregido)' : ''}: ${t.traducido}${t.confianza !== null && !t.corregido ? `  [confianza ${Math.round(t.confianza)}/100]` : ''}`)
      else l.push(`[${t.hora}] Personal de salud: ${t.original}`, `        → ${langName}: ${t.traducido}`)
    }
    if (analisis?.sintomas.length) {
      l.push('', 'SÍNTOMAS DETECTADOS (automático, verificar)')
      for (const s of analisis.sintomas) l.push(`- ${s.etiqueta}: ${ESTADO_TXT[s.estado]}${s.duracion ? `, ${s.duracion}` : ''}${s.intensidad ? `, intensidad ${s.intensidad}` : ''}${s.alarma && s.estado !== 'negado' ? '  ⚠ SIGNO DE ALARMA' : ''}`)
    }
    if (analisis?.alarmas.length) l.push('', `SIGNOS DE ALARMA: ${analisis.alarmas.join('; ')}`)
    if (conclusion) {
      l.push('', 'CONCLUSIÓN ALTERNA (IA, orientativa)', conclusion.resumen)
      if (conclusion.motivo_consulta) l.push(`Motivo: ${conclusion.motivo_consulta}`)
      for (const h of conclusion.hipotesis) l.push(`- Considerar: ${h.condicion} (${h.probabilidad}) — ${h.por_que}`)
      if (conclusion.recomendacion_general) l.push(`Sugerencia: ${conclusion.recomendacion_general}`)
    }
    l.push('', analisis?.aviso ?? 'Herramienta experimental. No es un diagnóstico.')
    const blob = new Blob([l.join('\n')], { type: 'text/plain;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `consulta_${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.txt`
    a.click(); URL.revokeObjectURL(a.href)
  }

  // ── Render ──────────────────────────────────────────────────────────────────

  const ocupado = turnos.some(t => t.estado === 'procesando')
  const presentes = analisis?.sintomas.filter(s => s.estado !== 'negado') ?? []
  const negados = analisis?.sintomas.filter(s => s.estado === 'negado') ?? []
  const preguntas = [...(analisis?.preguntas_sugeridas ?? []), ...(conclusion && !conclusionVieja ? conclusion.preguntas_sugeridas : [])]
    .filter((p, i, arr) => arr.indexOf(p) === i).slice(0, 8)

  return (
    <div className="cm-page">
      <header className="cm-header">
        <div>
          <h1 className="cm-title"><Stethoscope size={22} aria-hidden="true" /> Consulta asistida <span className="cm-beta">Experimental</span></h1>
          <p className="cm-sub">Conversación por turnos entre el personal de salud y un paciente que habla {langName}. Cada mensaje se traduce y queda en la bitácora.</p>
        </div>
        <div className="cm-header-acciones">
          <label className="cm-lengua">
            <span>Lengua del paciente</span>
            <select value={lenguaId ?? ''} onChange={e => setLenguaId(Number(e.target.value))} disabled={!lenguas.length || ocupado}>
              {lenguas.map(l => <option key={l.id} value={l.id}>{l.nombre}</option>)}
            </select>
          </label>
          <button type="button" className="cm-btn" onClick={exportar} disabled={!listos.length}><Download size={15} /> Exportar</button>
          <button type="button" className="cm-btn" onClick={nuevaConsulta}><RotateCcw size={15} /> Nueva consulta</button>
        </div>
      </header>

      {analisis?.alarmas.length ? (
        <div className="cm-alarma" role="alert">
          <ShieldAlert size={18} aria-hidden="true" />
          <div><strong>Signos de alarma detectados:</strong> {analisis.alarmas.join(' · ')}. Valore atención prioritaria o remisión.</div>
        </div>
      ) : null}

      <div className="cm-layout">
        {/* ── Chat ── */}
        <section className="cm-chat" aria-label="Bitácora de la consulta">
          <ol className="cm-lista" aria-live="polite" ref={listaRef}>
            {!turnos.length && (
              <li className="cm-vacio">
                <MessageCircleQuestion size={30} aria-hidden="true" />
                <p><strong>Empiece la conversación.</strong> El personal de salud habla o escribe en español a la derecha; el paciente pulsa el botón de la izquierda y habla en {langName}.</p>
                <p className="cm-vacio-tip">Use frases cortas y una idea por turno: la traducción se apoya en el glosario y funciona mejor así.</p>
              </li>
            )}
            {turnos.map(t => (
              <Burbuja key={t.id} t={t} lengua={lengua?.codigo ?? ''} langName={langName}
                onEditar={editar} onBorrar={borrar} onReintentar={reintentar} />
            ))}
            {rec.isRecording && (
              <li className="cm-turno cm-turno--paciente cm-turno--vivo">
                <div className="cm-avatar" aria-hidden="true"><Mic size={16} /></div>
                <div className="cm-burbuja"><span className="cm-quien">Escuchando al paciente…</span>
                  <p className="cm-original cm-original--lengua">{liveText || '…'}</p></div>
              </li>
            )}
          </ol>

          {/* ── Dos lados: paciente (lengua) · personal de salud (español) ── */}
          <div className="cm-composer">
            <div className="cm-lado cm-lado--paciente">
              <button type="button" className={`cm-hablar cm-hablar--paciente${rec.isRecording ? ' is-rec' : ''}`}
                onClick={() => void rec.toggleRecording()} disabled={!lenguaId || dictando}
                aria-pressed={rec.isRecording}>
                {rec.isRecording ? <Square size={22} /> : <Mic size={22} />}
                <span>{rec.isRecording ? 'Terminar' : `Paciente habla en ${langName}`}</span>
              </button>
              <div className="cm-escribir">
                <textarea ref={pacienteRef} rows={1} value={textoPaciente} placeholder={`o escribir en ${langName}…`}
                  onChange={e => setTextoPaciente(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); enviarTexto('paciente', textoPaciente); setTextoPaciente('') } }}
                  aria-label={`Escribir lo que dice el paciente en ${langName}`} />
                <SpecialKeyboardToggle className="cm-kb-toggle" open={kb.open} onToggle={() => kb.open ? kb.setOpen(false) : kb.openKeyboard()} />
                <button type="button" className="cm-enviar" aria-label="Enviar mensaje del paciente" disabled={!textoPaciente.trim() || !lenguaId}
                  onClick={() => { enviarTexto('paciente', textoPaciente); setTextoPaciente('') }}><Send size={16} /></button>
              </div>
            </div>

            <div className="cm-lado cm-lado--medico">
              <button type="button" className={`cm-hablar cm-hablar--medico${dictando ? ' is-rec' : ''}`}
                onClick={dictar} disabled={!SpeechRec || !lenguaId || rec.isRecording} aria-pressed={dictando}
                title={SpeechRec ? 'Dictado en español con el reconocedor del navegador' : 'Este navegador no permite dictado; use Chrome o Edge, o escriba'}>
                {dictando ? <Square size={22} /> : <Mic size={22} />}
                <span>{dictando ? 'Terminar' : 'Hablar en español'}</span>
              </button>
              <div className="cm-escribir">
                <textarea rows={1} value={textoMedico} placeholder="o escribir en español…" lang="es"
                  onChange={e => setTextoMedico(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); enviarTexto('medico', textoMedico); setTextoMedico('') } }}
                  aria-label="Escribir en español lo que dice el personal de salud" />
                <button type="button" className="cm-enviar cm-enviar--medico" aria-label="Enviar mensaje del personal de salud" disabled={!textoMedico.trim() || !lenguaId}
                  onClick={() => { enviarTexto('medico', textoMedico); setTextoMedico('') }}><Send size={16} /></button>
              </div>
            </div>
          </div>
          {errorMic && <p className="cm-error cm-error--suelto"><AlertTriangle size={14} /> {errorMic}</p>}

          {kb.open && (
            <div className="trx-kb" role="group" aria-label="Teclado de caracteres especiales">
              <div className="trx-kb-head">
                <span className="trx-kb-title"><span className="trx-kb-badge" aria-hidden="true"><Keyboard size={15} /></span>Caracteres de lenguas indígenas</span>
                <button type="button" className="trx-kb-close" onClick={() => kb.setOpen(false)} aria-label="Cerrar teclado"><X size={16} /></button>
              </div>
              <SpecialKeyboardPanel open={kb.open} onClose={() => kb.setOpen(false)} onInsert={kb.insertAtCursor} onDelete={kb.deleteChar}
                onSpace={() => kb.insertAtCursor(' ')} onEnter={() => { enviarTexto('paciente', textoPaciente); setTextoPaciente('') }}
                onAccent={kb.acentuar} aviso={kb.aviso} valor={textoPaciente} onReplace={setTextoPaciente} />
            </div>
          )}
        </section>

        {/* ── Panel clínico ── */}
        <aside className="cm-panel" aria-label="Apoyo clínico">
          <div className="cm-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={panel === 'sintomas'} className={panel === 'sintomas' ? 'is-on' : ''} onClick={() => setPanel('sintomas')}>
              <ClipboardList size={15} /> Síntomas{presentes.length ? ` (${presentes.length})` : ''}
            </button>
            <button type="button" role="tab" aria-selected={panel === 'conclusion'} className={panel === 'conclusion' ? 'is-on' : ''} onClick={() => setPanel('conclusion')}>
              <Sparkles size={15} /> Conclusión alterna
            </button>
          </div>

          {panel === 'sintomas' ? (
            <div className="cm-panel-body">
              {!presentes.length && !negados.length ? (
                <p className="cm-panel-vacio">Los síntomas que mencione el paciente aparecerán aquí, con su duración e intensidad cuando las diga.</p>
              ) : (
                <ul className="cm-sintomas">
                  {presentes.map(s => (
                    <li key={s.clave} className={`cm-sintoma${s.alarma ? ' is-alarma' : ''}`} title={s.evidencia.join('\n')}>
                      <span className="cm-sintoma-nombre">{s.alarma && <AlertTriangle size={13} aria-label="signo de alarma" />}{s.etiqueta}</span>
                      <span className="cm-sintoma-meta">{ESTADO_TXT[s.estado]}{s.duracion ? ` · ${s.duracion}` : ''}{s.intensidad ? ` · ${s.intensidad}` : ''}</span>
                    </li>
                  ))}
                  {negados.map(s => (
                    <li key={s.clave} className="cm-sintoma is-negado" title={s.evidencia.join('\n')}>
                      <span className="cm-sintoma-nombre">{s.etiqueta}</span><span className="cm-sintoma-meta">lo niega</span>
                    </li>
                  ))}
                </ul>
              )}

              {preguntas.length > 0 && (
                <div className="cm-preguntas">
                  <h3><MessageCircleQuestion size={15} /> Preguntas sugeridas</h3>
                  <p className="cm-hint">Toque una para enviarla traducida al paciente.</p>
                  <div className="cm-chips">
                    {preguntas.map(p => (
                      <button key={p} type="button" className="cm-chip" disabled={!lenguaId} onClick={() => enviarTexto('medico', p)}>{p}</button>
                    ))}
                  </div>
                </div>
              )}

              <button type="button" className="cm-btn cm-btn--primario cm-btn--ancho" onClick={() => void generarConclusion()} disabled={!listos.length || conclEstado === 'cargando'}>
                <Sparkles size={15} /> Generar conclusión alterna
              </button>
            </div>
          ) : (
            <div className="cm-panel-body">
              {conclEstado === 'cargando' && <p className="cm-procesando"><Loader2 size={15} className="spin" /> Analizando la conversación con el modelo local… (puede tardar hasta un minuto)</p>}
              {conclEstado === 'no_disponible' && <p className="cm-error"><AlertTriangle size={14} /> El modelo de apoyo no respondió. Los síntomas y las preguntas siguen disponibles.</p>}
              {conclEstado === 'sin_datos' && <p className="cm-panel-vacio">Aún no hay nada dicho por el paciente para analizar.</p>}
              {conclEstado === 'error' && <p className="cm-error"><AlertTriangle size={14} /> No se pudo conectar con el servidor.</p>}

              {conclusion && conclEstado !== 'cargando' && (
                <div className="cm-concl">
                  {conclusionVieja && <p className="cm-flag cm-flag--warn">La conversación cambió desde que se generó. Vuelva a generarla.</p>}
                  {conclusion.motivo_consulta && <p className="cm-concl-motivo"><strong>Motivo:</strong> {conclusion.motivo_consulta}</p>}
                  {conclusion.resumen && <p>{conclusion.resumen}</p>}
                  {conclusion.hipotesis.length > 0 && (
                    <>
                      <h3>Posibilidades a considerar</h3>
                      <ul className="cm-hipotesis">
                        {conclusion.hipotesis.map(h => (
                          <li key={h.condicion}><span className={`cm-prob cm-prob--${h.probabilidad}`}>{h.probabilidad}</span>
                            <strong>{h.condicion}</strong>{h.por_que && <span className="cm-porque"> — {h.por_que}</span>}</li>
                        ))}
                      </ul>
                    </>
                  )}
                  {conclusion.signos_alarma.length > 0 && (
                    <><h3>Vigilar</h3><ul className="cm-vigilar">{conclusion.signos_alarma.map(s => <li key={s}>{s}</li>)}</ul></>
                  )}
                  {conclusion.recomendacion_general && <p className="cm-concl-reco"><strong>Siguiente paso sugerido:</strong> {conclusion.recomendacion_general}</p>}
                  {conclusion.dudas_traduccion && <p className="cm-flag cm-flag--warn">Posibles dudas de traducción: {conclusion.dudas_traduccion}</p>}
                </div>
              )}
              {!conclusion && !conclEstado && <p className="cm-panel-vacio">Un resumen de la consulta con posibilidades a considerar y el siguiente paso sugerido. Lo genera un modelo de lenguaje local; nada sale del servidor de la universidad.</p>}

              <button type="button" className="cm-btn cm-btn--primario cm-btn--ancho" onClick={() => void generarConclusion()} disabled={!listos.length || conclEstado === 'cargando'}>
                <Sparkles size={15} /> {conclusion ? 'Volver a generar' : 'Generar conclusión alterna'}
              </button>
            </div>
          )}

          <p className="cm-aviso"><Info size={13} aria-hidden="true" /> {analisis?.aviso ?? 'Herramienta experimental de apoyo a la comunicación. No es un diagnóstico ni reemplaza el criterio del personal de salud.'} La bitácora se guarda solo en este navegador.</p>
        </aside>
      </div>
    </div>
  )
}
