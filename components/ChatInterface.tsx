
import React, { useState, useEffect, useRef, useCallback } from 'react';
import { User, Message, Attachment, CaseStatus } from '../types';
import { sendMessageToJustino, validateDocumentContent, createInitialWelcomeMessage } from '../services/justino-service';
import { Send, Paperclip, ExternalLink, Globe, Loader2, ShieldCheck, AlertCircle, TrendingUp, Lock, RotateCcw } from 'lucide-react';

interface ChatInterfaceProps {
  user: User;
  messages: Message[];
  caseStatus?: CaseStatus;
  caseId?: string;
  caseJurisdiction?: { state?: string | null; city?: string | null } | null;
  onNewMessage: (msg: Message) => void;
  onAddFile: (name: string, type: string, content: string, origin?: 'generated' | 'uploaded') => void;
}

interface PendingTurnState {
  turnId: string;
  text: string;
  attachment?: Attachment | null;
  attachmentUploaded?: boolean;
  userId: string;
  caseId: string;
  createdAt: string;
  status: 'sending' | 'failed';
  errorMessage?: string;
  errorCode?: string;
}

const STRATEGIC_STEPS = [
  "Iniciando Análisis Estratégico...",
  "Analizando debilidades de la contraparte...",
  "Fundamentando con legislación mexicana vigentes...",
  "Buscando jurisprudencia ganadora...",
  "Diseñando la mejor jugada legal...",
  "Blindando tu declaración..."
];

const getPendingTurnStorageKey = (userId: string, caseId?: string) =>
  `justino_pending_turn_${userId}_${caseId || 'default'}`;

const createFreshTurnId = () =>
  typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `turn_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

const readStoredPendingTurn = (userId: string, caseId?: string): PendingTurnState | null => {
  if (typeof sessionStorage === 'undefined' || !userId) return null;
  const targetCase = caseId || 'default';
  try {
    const raw = sessionStorage.getItem(getPendingTurnStorageKey(userId, caseId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PendingTurnState;
    if (!parsed?.turnId || parsed.userId !== userId || parsed.caseId !== targetCase) {
      return null;
    }
    return {
      ...parsed,
      // Si se recargó la página mientras estaba "sending", permitir reintento inmediato
      status: 'failed',
      errorMessage:
        parsed.errorMessage ||
        'Este mensaje quedó pendiente de confirmación al recargar la sesión. Puedes reintentar enviarlo con el mismo identificador de turno.'
    };
  } catch {
    return null;
  }
};

const writeStoredPendingTurn = (pending: PendingTurnState | null, userId: string, caseId?: string) => {
  if (typeof sessionStorage === 'undefined' || !userId) return;
  try {
    const key = getPendingTurnStorageKey(userId, caseId);
    if (!pending) {
      sessionStorage.removeItem(key);
    } else {
      sessionStorage.setItem(key, JSON.stringify(pending));
    }
  } catch {}
};

export const ChatInterface: React.FC<ChatInterfaceProps> = ({ 
  user, 
  messages, 
  caseStatus,
  caseId,
  caseJurisdiction,
  onNewMessage, 
  onAddFile 
}) => {
  const [input, setInput] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [loadingStep, setLoadingStep] = useState(0);
  const [attachment, setAttachment] = useState<Attachment | null>(null);
  const [pendingTurn, setPendingTurn] = useState<PendingTurnState | null>(() =>
    readStoredPendingTurn(user.id, caseId)
  );
  
  const isClosed = caseStatus === 'closed';

  const scrollRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (messages.length === 0) {
      const displayName = user?.preferredName || user?.username;
      onNewMessage(createInitialWelcomeMessage(displayName, caseJurisdiction));
    }
  }, [messages, onNewMessage, user, caseJurisdiction]);

  // Al cambiar de usuario o expediente, aislar el turno pendiente y reconciliar con historial de BD
  useEffect(() => {
    const loaded = readStoredPendingTurn(user.id, caseId);
    if (!loaded) {
      setPendingTurn(null);
      return;
    }

    const alreadyPersisted = messages.some(
      (m) => m.turnId === loaded.turnId || m.id === loaded.turnId
    );
    if (alreadyPersisted) {
      writeStoredPendingTurn(null, user.id, caseId);
      setPendingTurn(null);
      return;
    }

    setPendingTurn(loaded);
  }, [user.id, caseId, messages]);

  useEffect(() => {
    let interval: any;
    if (isSending) {
      interval = setInterval(() => {
        setLoadingStep((prev) => (prev + 1) % STRATEGIC_STEPS.length);
      }, 2500);
    }
    return () => clearInterval(interval);
  }, [isSending]);

  const sanitizeDocumentText = (txt: string) => {
    if (!txt) return "";
    let clean = txt.replace(/\*\*/g, '').replace(/\*/g, '').trim();
    clean = clean.replace(/(?:\b\d+,\s*){5,}\b\d+\b/g, '1, 2, 14, 16, 20');
    clean = clean.replace(/,\s*,/g, ',').replace(/,\s*( de| por| en| con| a| que)\b/gi, '$1');
    return clean;
  };

  const renderFormattedText = (text: string) => {
    if (!text) return null;
    const parts = text.split(/(\*\*.*?\*\*|\*.*?\*)/g);
    return parts.map((part, index) => {
      if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
        return <strong key={index} className="font-bold text-navy-950">{part.slice(2, -2)}</strong>;
      } else if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
        return <span key={index} className="font-semibold text-navy-900">{part.slice(1, -1)}</span>;
      }
      return part;
    });
  };

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isSending, pendingTurn]);

  const processGeneratedDocuments = useCallback((rawText: string): string => {
    const docTagRegex = /\[DOCUMENTO_OFICIAL:\s*([\s\S]+?)\]/gi;
    const docMatches = [...rawText.matchAll(docTagRegex)];
    let finalBotText = rawText;

    if (docMatches.length > 0) {
      docMatches.forEach(match => {
        const [fullMatch, inside] = match;
        const parts = inside.split('|');
        let title = "Documento Legal";
        let content = "";
        let location = "Juzgado de lo Familiar o Dependencia Competente de tu ciudad";

        if (parts.length >= 3) {
          title = parts[0].trim();
          location = parts[parts.length - 1].trim();
          content = parts.slice(1, -1).join('|').trim();
        } else if (parts.length === 2) {
          title = parts[0].trim();
          content = parts[1].trim();
        } else {
          content = inside.trim();
        }

        content = sanitizeDocumentText(content.replace(/^\d+:\s*/gm, ''));
        title = sanitizeDocumentText(title);
        location = sanitizeDocumentText(location);

        const validation = validateDocumentContent(content, title, {
          expectedIdentity: { full_name: user?.preferredName || user?.username },
          expectedJurisdiction: caseJurisdiction || undefined
        });

        if (validation.isValid) {
          onAddFile(
            title,
            "Solicitud Legal",
            `${content}\n\n---\nUBICACIÓN DE ENTREGA FÍSICA:\n${location}\n(Presentar en original y 2 copias con identificación oficial)`,
            'generated'
          );
          finalBotText = finalBotText.replace(fullMatch, "");
        } else {
          console.warn("[GUARDRAIL DOCUMENTAL] Documento bloqueado por campos pendientes:", validation.missingFields);
          finalBotText = finalBotText.replace(fullMatch, "").trim();
          finalBotText += `\n\n⚠️ **Validación de documento:** Para dejar tu escrito 100% formal listo para firma sin corchetes de relleno, aún requerimos precisar: **${validation.missingFields.join(', ')}**. Por favor, indícamelos para redactar tu documento definitivo.`;
        }
      });

      finalBotText = finalBotText.trim();
      if (!finalBotText) {
        finalBotText = "Tu documento oficial está listo y guardado en tu Bóveda Digital para que lo puedas revisar, descargar e imprimir cuando desees.";
      }
      return finalBotText;
    }

    if (rawText.includes("[DOCUMENTO_OFICIAL:")) {
      const startIndex = rawText.indexOf("[DOCUMENTO_OFICIAL:");
      const rawTag = rawText.substring(startIndex);
      const inside = rawTag.replace(/^\[DOCUMENTO_OFICIAL:\s*/i, '').replace(/\]\s*$/, '').trim();
      const parts = inside.split('|');
      let title = "Documento Legal";
      let content = "";
      let location = "Juzgado de lo Familiar o Dependencia Competente de tu ciudad";

      if (parts.length >= 3) {
        title = parts[0].trim();
        location = parts[parts.length - 1].trim();
        content = parts.slice(1, -1).join('|').trim();
      } else if (parts.length === 2) {
        title = parts[0].trim();
        content = parts[1].trim();
      } else {
        content = inside;
      }

      content = sanitizeDocumentText(content.replace(/^\d+:\s*/gm, ''));
      title = sanitizeDocumentText(title);
      location = sanitizeDocumentText(location);

      const validation = validateDocumentContent(content, title, {
        expectedIdentity: { full_name: user?.preferredName || user?.username },
        expectedJurisdiction: caseJurisdiction || undefined
      });

      if (validation.isValid && content.length > 10) {
        onAddFile(
          title,
          "Solicitud Legal",
          `${content}\n\n---\nUBICACIÓN DE ENTREGA FÍSICA:\n${location}\n(Presentar en original y 2 copias con identificación oficial)`,
          'generated'
        );

        finalBotText = rawText.substring(0, startIndex).trim();
        if (!finalBotText) {
          finalBotText = "Tu documento oficial está listo y guardado en tu Bóveda Digital para que lo puedas revisar, descargar e imprimir cuando desees.";
        }
      } else {
        finalBotText = rawText.substring(0, startIndex).trim();
        finalBotText += `\n\n⚠️ **Validación de documento:** El escrito no pudo ser emitido de forma definitiva porque faltan datos esenciales: **${validation.missingFields.join(', ')}**. Por favor proporcióname estos datos.`;
      }
    }

    return finalBotText;
  }, [user, caseJurisdiction, onAddFile]);

  const dispatchTurn = async (turn: PendingTurnState, historySnapshot: Message[]) => {
    setIsSending(true);
    const activeTurn: PendingTurnState = { ...turn, status: 'sending', errorMessage: undefined, errorCode: undefined };
    setPendingTurn(activeTurn);
    writeStoredPendingTurn(activeTurn, user.id, caseId);

    // Mostrar burbuja del usuario exactamente una vez para este turnId
    const userBubbleExists = messages.some(
      (m) => m.sender === 'user' && (m.id === turn.turnId || m.turnId === turn.turnId)
    );
    if (!userBubbleExists) {
      onNewMessage({
        id: turn.turnId,
        turnId: turn.turnId,
        text: turn.text || (turn.attachment ? `Analizando: ${turn.attachment.name}` : ""),
        sender: 'user',
        timestamp: new Date(),
        attachment: turn.attachment || undefined
      });
    }

    // Subir archivo adjunto solo una vez por turno
    if (turn.attachment && !turn.attachmentUploaded) {
      onAddFile(
        turn.attachment.name,
        turn.attachment.type,
        turn.attachment.content,
        'uploaded'
      );
      activeTurn.attachmentUploaded = true;
      writeStoredPendingTurn(activeTurn, user.id, caseId);
    }

    try {
      const response = await sendMessageToJustino(
        turn.text,
        historySnapshot,
        turn.attachment || undefined,
        user.preferredName || user.username,
        caseId,
        turn.turnId
      );

      const finalBotText = processGeneratedDocuments(response.text);

      // Limpiar estado pendiente confirmado en BD
      writeStoredPendingTurn(null, user.id, caseId);
      setPendingTurn(null);

      // Evitar duplicar la respuesta del asistente para este turnId
      const botBubbleId = `bot_${turn.turnId}`;
      const botExists = messages.some(
        (m) => m.sender === 'bot' && (m.id === botBubbleId || m.turnId === turn.turnId)
      );
      if (!botExists) {
        onNewMessage({
          id: botBubbleId,
          turnId: turn.turnId,
          text: finalBotText,
          sender: 'bot',
          timestamp: new Date(),
          sources: response.sources && response.sources.length > 0 ? response.sources : undefined
        });
      }
    } catch (error: any) {
      const errorDetails =
        error?.message && typeof error.message === 'string'
          ? error.message
          : 'Tuve una interrupción de conexión o de guardado al procesar tu consulta. Usa el botón Reintentar para completar este turno.';
      const errorCode = error?.code ? String(error.code) : undefined;

      // Si hubo conflicto de contenido distinto para un mismo turnId, descartar pendiente para que el usuario envíe mensaje nuevo
      if (errorCode === 'TURN_CONTENT_MISMATCH') {
        writeStoredPendingTurn(null, user.id, caseId);
        setPendingTurn(null);
        onNewMessage({
          id: 'error-' + Date.now(),
          text: `⚠️ ${errorDetails}`,
          sender: 'bot',
          timestamp: new Date()
        });
      } else {
        const failedTurn: PendingTurnState = {
          ...activeTurn,
          status: 'failed',
          errorMessage: errorDetails,
          errorCode
        };
        writeStoredPendingTurn(failedTurn, user.id, caseId);
        setPendingTurn(failedTurn);
      }
    } finally {
      setIsSending(false);
    }
  };

  const handleSend = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (isClosed) {
      onNewMessage({
        id: 'closed-notice-' + Date.now(),
        text: "🔒 Este expediente se encuentra CERRADO formalmente. No es posible generar nuevas consultas o estrategias sobre un asunto finalizado.",
        sender: 'bot',
        timestamp: new Date()
      });
      return;
    }

    if ((!input.trim() && !attachment) || isSending) return;

    const currentInput = input;
    const currentAttachment = attachment;
    const freshTurnId = createFreshTurnId();

    setInput('');
    setAttachment(null);

    // Excluir cualquier turno previo fallido no persistido si el usuario envía un mensaje nuevo
    const prevFailedTurnId = pendingTurn?.turnId;
    const cleanHistory = messages.filter(
      (m) =>
        m.id !== 'welcome' &&
        !m.id.startsWith('error-') &&
        (!prevFailedTurnId || (m.id !== prevFailedTurnId && m.turnId !== prevFailedTurnId))
    );

    const newTurn: PendingTurnState = {
      turnId: freshTurnId,
      text: currentInput,
      attachment: currentAttachment,
      attachmentUploaded: false,
      userId: user.id,
      caseId: caseId || 'default',
      createdAt: new Date().toISOString(),
      status: 'sending'
    };

    await dispatchTurn(newTurn, cleanHistory);
  };

  const handleRetryPendingTurn = async () => {
    if (!pendingTurn || isSending || isClosed) return;

    const cleanHistory = messages.filter(
      (m) =>
        m.id !== 'welcome' &&
        !m.id.startsWith('error-') &&
        m.id !== pendingTurn.turnId &&
        m.turnId !== pendingTurn.turnId
    );

    await dispatchTurn(pendingTurn, cleanHistory);
  };

  const handleDiscardPendingTurn = () => {
    writeStoredPendingTurn(null, user.id, caseId);
    setPendingTurn(null);
  };

  return (
    <div className="flex flex-col h-full bg-slate-50 relative">
      <div className="flex-1 overflow-y-auto p-4 md:p-10 space-y-10 no-scrollbar">
        {messages.map((msg) => (
          <div key={msg.id} className={`flex w-full ${msg.sender === 'user' ? 'justify-end' : 'justify-start'} animate-fade-in-up`}>
            <div className={`max-w-[85%] md:max-w-[75%] ${
              msg.sender === 'user' 
                ? 'bg-navy-900 text-white rounded-3xl rounded-tr-none px-6 py-5 shadow-xl' 
                : 'bg-white text-navy-900 rounded-3xl rounded-tl-none px-8 py-7 shadow-sm border border-slate-100'
            }`}>
              <div className="space-y-4">
                <div className="whitespace-pre-wrap leading-relaxed text-[15px] font-medium">
                  {renderFormattedText(
                    msg.id === 'welcome' && (user?.preferredName || user?.username) && !msg.text.includes(user?.preferredName || user?.username || '')
                      ? msg.text.replace(/^Hola(,\s*bienvenido)?/i, `Hola **${user?.preferredName || user?.username}**, bienvenido`)
                      : msg.text
                  )}
                </div>
                
                {msg.sources && (
                  <div className="mt-6 pt-6 border-t border-slate-100">
                    <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-4 flex items-center gap-2">
                      <Globe className="w-3 h-3 text-emerald-500" /> Precedentes Estratégicos
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {msg.sources.map((s, i) => (
                        <a key={i} href={s.uri} target="_blank" rel="noopener" className="inline-flex items-center gap-2 px-4 py-2 bg-slate-50 border border-slate-200 rounded-xl text-[11px] font-bold text-navy-900 hover:border-emerald-500 transition-all">
                          <ExternalLink className="w-3 h-3 text-emerald-600" /> <span className="truncate max-w-[180px]">{s.title}</span>
                        </a>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        ))}

        {pendingTurn && pendingTurn.status === 'failed' && !isSending && (
          <div className="flex w-full justify-start animate-fade-in-up" data-testid="pending-turn-retry-banner">
            <div className="max-w-[85%] md:max-w-[75%] bg-amber-50 text-navy-900 rounded-3xl rounded-tl-none px-6 py-5 shadow-md border border-amber-300 space-y-3">
              <div className="flex items-start gap-3">
                <AlertCircle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <p className="text-xs font-black uppercase tracking-wider text-amber-800">
                    Envío pendiente de confirmación
                  </p>
                  <p className="text-sm text-slate-700 leading-relaxed">
                    {pendingTurn.errorMessage || 'No fue posible confirmar el guardado de este turno.'}
                  </p>
                  <p className="text-xs text-slate-500 italic line-clamp-2">
                    &ldquo;{pendingTurn.text || pendingTurn.attachment?.name}&rdquo;
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={handleRetryPendingTurn}
                  disabled={isClosed}
                  className="inline-flex items-center gap-2 px-4 py-2 bg-navy-900 hover:bg-emerald-600 text-white text-xs font-bold uppercase tracking-wider rounded-xl transition-all shadow-sm cursor-pointer disabled:opacity-40"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  Reintentar
                </button>
                <button
                  type="button"
                  onClick={handleDiscardPendingTurn}
                  className="inline-flex items-center gap-1.5 px-3 py-2 bg-white hover:bg-slate-100 text-slate-600 border border-slate-200 text-xs font-semibold rounded-xl transition-all cursor-pointer"
                >
                  Descartar
                </button>
              </div>
            </div>
          </div>
        )}

        {isSending && (
           <div className="flex w-full justify-start animate-fade-in-up">
             <div className="bg-white px-8 py-6 rounded-3xl rounded-tl-none shadow-2xl flex items-center gap-6 border-l-4 border-emerald-500">
               <div className="relative">
                  <div className="w-12 h-12 bg-emerald-500/10 rounded-full flex items-center justify-center">
                    <TrendingUp className="w-6 h-6 text-emerald-500 animate-pulse" />
                  </div>
                  <Loader2 className="w-12 h-12 text-emerald-500/20 animate-spin absolute inset-0" />
               </div>
               <div className="flex flex-col">
                 <span className="text-xs font-black text-navy-900 tracking-widest uppercase">Estratega en Acción</span>
                 <span className="text-[10px] text-emerald-600 font-bold uppercase tracking-[0.2em] animate-pulse">
                   {STRATEGIC_STEPS[loadingStep]}
                 </span>
               </div>
             </div>
           </div>
        )}
        <div ref={scrollRef} />
      </div>

      {/* Input Area */}
      <div className="bg-white border-t border-slate-100 p-4 md:p-6 z-20">
        <div className="max-w-4xl mx-auto">
          {isClosed ? (
            <div className="bg-slate-100 border border-slate-200 rounded-2xl p-6 flex flex-col sm:flex-row items-center justify-between gap-4 text-center sm:text-left shadow-inner">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-slate-200 flex items-center justify-center shrink-0">
                  <Lock className="w-5 h-5 text-slate-600" />
                </div>
                <div>
                  <h4 className="text-sm font-bold text-slate-800">Expediente Cerrado y Archivado</h4>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Este caso ha sido concluido. La recepción de mensajes y redacción de documentos está inactiva. Puedes consultar y descargar tus documentos en <strong>Mi Bóveda</strong>.
                  </p>
                </div>
              </div>
              <div className="shrink-0 text-xs font-bold uppercase tracking-wider text-slate-400 bg-white px-3 py-1.5 rounded-lg border border-slate-200">
                Solo Lectura
              </div>
            </div>
          ) : (
            <>
              <input type="file" ref={fileInputRef} className="hidden" onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) {
                  const reader = new FileReader();
                  reader.onload = (re) => setAttachment({ name: file.name, type: file.type, content: re.target?.result as string, isTextExtracted: true });
                  reader.readAsDataURL(file);
                }
              }} />

              <form onSubmit={handleSend} className="flex flex-col sm:flex-row items-stretch sm:items-end gap-3 md:gap-4">
                {/* Desktop Attach Button */}
                <button 
                  type="button" 
                  onClick={() => fileInputRef.current?.click()} 
                  className={`hidden sm:flex p-5 rounded-2xl transition-all items-center justify-center ${attachment ? 'bg-emerald-500 text-white' : 'bg-slate-100 text-slate-400 hover:bg-slate-200'}`}
                >
                  <Paperclip className="w-6 h-6" />
                </button>

                <div className="flex-1 flex flex-col sm:flex-row gap-3 md:gap-4 items-stretch sm:items-end">
                  <div className="flex-1 bg-slate-100 rounded-2xl border border-transparent focus-within:border-emerald-500 focus-within:bg-white transition-all shadow-inner relative">
                    {attachment && (
                      <div className="absolute -top-12 left-0 right-0 p-2">
                        <div className="bg-navy-900 text-white text-[10px] font-bold px-4 py-1.5 rounded-full flex items-center justify-between shadow-xl">
                          <span className="truncate">Evidencia: {attachment.name}</span>
                          <button type="button" onClick={() => setAttachment(null)} className="ml-4 hover:text-red-400 transition-colors">✕</button>
                        </div>
                      </div>
                    )}
                    <textarea
                      ref={textareaRef}
                      value={input}
                      onChange={(e) => setInput(e.target.value)}
                      onKeyDown={(e) => { if(e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSend(); } }}
                      placeholder="Describe tu situación..."
                      className="w-full min-h-[64px] max-h-40 p-6 resize-none bg-transparent focus:outline-none text-navy-900 font-bold placeholder:text-slate-400"
                      rows={1}
                    />
                  </div>

                  <div className="flex items-center gap-3">
                    {/* Mobile Attach Button */}
                    <button 
                      type="button" 
                      onClick={() => fileInputRef.current?.click()} 
                      className={`sm:hidden flex-1 p-5 rounded-2xl transition-all flex items-center justify-center ${attachment ? 'bg-emerald-500 text-white' : 'bg-slate-100 text-slate-400 hover:bg-slate-200'}`}
                    >
                      <Paperclip className="w-6 h-6" />
                    </button>

                    <button 
                      type="submit" 
                      disabled={(!input.trim() && !attachment) || isSending} 
                      className="flex-1 sm:flex-none p-6 bg-navy-900 text-white rounded-2xl hover:bg-emerald-600 disabled:opacity-20 transition-all shadow-xl active:scale-95 shrink-0 flex items-center justify-center"
                    >
                      <Send className="w-6 h-6" />
                    </button>
                  </div>
                </div>
              </form>
            </>
          )}
        </div>
        <div className="mt-4 flex items-center justify-center gap-3 text-[10px] font-black text-slate-300 uppercase tracking-[0.4em]">
           <ShieldCheck className="w-3 h-3 text-emerald-500" /> Bóveda Cifrada Activa
        </div>
      </div>
    </div>
  );
};

