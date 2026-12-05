
import React, { useState, useEffect } from 'react';
import { LandingPage } from './components/LandingPage';
import { LandingPageV2 } from './components/LandingPageV2';
import { OnboardingModal } from './components/OnboardingModal';
import { Dashboard } from './components/Dashboard';
import { LoginModal } from './components/LoginModal';
import { AdminLogin } from './components/AdminLogin';
import { AdminDashboard } from './components/AdminDashboard';
import { User, AppView, Message, VaultFile, CaseStatus } from './types';
import { supabase } from './services/supabaseClient';
import { config } from './config';
import {
  uploadToVault,
  closeCase,
  createNewCase,
  createInitialWelcomeMessage,
  normalizeKnownJurisdiction,
  getAuthHeaders
} from './services/justino-service';
import { Logo } from './components/Logo';

const clearAllPendingTurns = () => {
  try {
    for (const store of [typeof sessionStorage !== 'undefined' ? sessionStorage : null, typeof localStorage !== 'undefined' ? localStorage : null]) {
      if (!store) continue;
      const toDelete: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i);
        if (key && key.startsWith('justino_pending_turn_')) {
          toDelete.push(key);
        }
      }
      toDelete.forEach(k => store.removeItem(k));
    }
  } catch {}
};

const extractCaseJurisdiction = (c: any): { state?: string | null; city?: string | null } | null => {
  if (!c) return null;
  const state =
    normalizeKnownJurisdiction(c.state_jurisdiction) ||
    normalizeKnownJurisdiction(c.structured_state?.jurisdiction?.state);
  const city =
    normalizeKnownJurisdiction(c.city_jurisdiction) ||
    normalizeKnownJurisdiction(c.structured_state?.jurisdiction?.city);
  if (!state && !city) return null;
  return { state, city };
};

function App() {
  const urlParams = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
  const hasPaymentSuccess = Boolean(
    urlParams?.get('session_id') || 
    urlParams?.get('paid') || 
    urlParams?.get('success') || 
    urlParams?.get('payment')
  );

  const [view, setView] = useState<AppView>(hasPaymentSuccess ? 'onboarding' : 'landing');
  const [showLoginModal, setShowLoginModal] = useState(false);
  const [onboardingStep, setOnboardingStep] = useState<number>(hasPaymentSuccess ? 2 : 1);
  
  const [user, setUser] = useState<User | null>(null);
  const [messages, setMessages] = useState<Message[]>([createInitialWelcomeMessage()]);
  const [vaultFiles, setVaultFiles] = useState<VaultFile[]>([]);
  const [currentCaseId, setCurrentCaseId] = useState<string | null>(null);
  const [caseJurisdiction, setCaseJurisdiction] = useState<{ state?: string | null; city?: string | null } | null>(null);
  const [caseStatus, setCaseStatus] = useState<CaseStatus>('analyzing');
  const [isAuthInitializing, setIsAuthInitializing] = useState<boolean>(true);

  // The new high-converting landing page (LandingPageV2) is now the DEFAULT for root (/) and /lp.
  // The previous landing page remains preserved and accessible for traffic via /v1, /respaldo, /original, ?v=1, etc.
  const detectIsPreviousLanding = (): boolean => {
    if (typeof window === 'undefined') return false;
    const path = window.location.pathname.toLowerCase();
    const params = new URLSearchParams(window.location.search);
    const hash = window.location.hash.toLowerCase();
    return (
      path.startsWith('/v1') || 
      path.startsWith('/respaldo') || 
      path.startsWith('/original') || 
      path.startsWith('/antigua') ||
      params.get('v') === '1' || 
      params.get('version') === '1' || 
      params.get('respaldo') === 'true' ||
      hash.includes('v1') ||
      hash.includes('respaldo')
    );
  };

  const [isPreviousLanding, setIsPreviousLanding] = useState<boolean>(detectIsPreviousLanding);

  useEffect(() => {
    const handleUrlChange = () => {
      setIsPreviousLanding(detectIsPreviousLanding());
    };
    window.addEventListener('popstate', handleUrlChange);
    window.addEventListener('hashchange', handleUrlChange);
    return () => {
      window.removeEventListener('popstate', handleUrlChange);
      window.removeEventListener('hashchange', handleUrlChange);
    };
  }, []);

  // Detect payment return or session_id in URL upon mount or state changes
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const isPaid = Boolean(
      params.get('session_id') || 
      params.get('paid') || 
      params.get('success') || 
      params.get('payment')
    );
    if (isPaid) {
      setView('onboarding');
      setOnboardingStep(2);
    }
  }, []);

  // Helper to ensure safe non-privileged profile fields & active case record in Supabase
  const ensureUserProfileAndCase = async (userId: string, email: string, preferredName?: string) => {
    if (!supabase) return;
    try {
      let targetUserId = userId;
      const isValidUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetUserId);
      if (!isValidUuid) {
        const { data: { session } } = await supabase.auth.getSession();
        if (session?.user?.id) {
          targetUserId = session.user.id;
        } else {
          console.warn("Skipping direct profile check for non-UUID temporary user:", targetUserId);
          return;
        }
      }

      const cleanUsername = preferredName
        ? preferredName.toLowerCase().replace(/[^a-z0-9_.-]/g, '')
        : (email ? email.split('@')[0] : 'usuario');

      const displayName = preferredName || email.split('@')[0];

      // Solo lectura y actualización segura de campos de perfil no privilegiados (nunca has_active_access ni role)
      const { data: existingProfile } = await supabase
        .from('profiles')
        .select('id, full_name, display_name, username')
        .eq('id', targetUserId)
        .maybeSingle();

      if (existingProfile?.id && (!existingProfile.display_name || !existingProfile.username)) {
        await supabase
          .from('profiles')
          .update({
            full_name: existingProfile.full_name || displayName,
            display_name: existingProfile.display_name || displayName,
            username: existingProfile.username || cleanUsername,
            updated_at: new Date().toISOString()
          })
          .eq('id', targetUserId);
      }

      // Asegurar/recuperar expediente inicial exclusivamente a través del backend autenticado
      const headers = await getAuthHeaders();
      if (headers["Authorization"]) {
        const ensureRes = await fetch('/api/v1/cases/ensure', {
          method: 'POST',
          headers,
          body: JSON.stringify({ preferredName: displayName })
        });
        if (ensureRes.ok) {
          const ensureData = await ensureRes.json();
          if (ensureData?.case?.id) {
            setCurrentCaseId(ensureData.case.id);
            setCaseJurisdiction(extractCaseJurisdiction(ensureData.case));
            return;
          }
        }
      }

      // Fallback solo de lectura si el backend aún no respondió
      const { data: existingCases } = await supabase
        .from('legal_cases')
        .select('id, state_jurisdiction, city_jurisdiction, structured_state')
        .eq('user_id', targetUserId)
        .order('updated_at', { ascending: false })
        .limit(1);

      if (existingCases && existingCases.length > 0) {
        setCurrentCaseId(existingCases[0].id);
        setCaseJurisdiction(extractCaseJurisdiction(existingCases[0]));
      }
    } catch (err) {
      console.warn("Could not ensure profile/case in Supabase:", err);
    }
  };

  useEffect(() => {
    if (!supabase) return;

    // Supabase Auth Listener (The Single Source of Truth)
    const { data: { subscription } } = supabase.auth.onAuthStateChange(async (event, session) => {
      const params = new URLSearchParams(window.location.search);
      const isPaidPending = Boolean(
        params.get('session_id') || 
        params.get('paid') || 
        params.get('success') || 
        params.get('payment')
      );

      // If user just returned from payment, do NOT auto-jump to dashboard: wait for them to submit username/password in onboarding modal
      if (isPaidPending) {
        return;
      }

      if (session?.user) {
        const userMeta = (session.user.user_metadata as any) || {};
        const storedPref = typeof localStorage !== 'undefined' ? localStorage.getItem('justino_preferred_name') : '';
        let preferredName = userMeta.preferred_name || storedPref || userMeta.username || session.user.email?.split('@')[0] || 'Usuario';
        let cleanUsername = userMeta.username || session.user.email?.split('@')[0] || 'Usuario';

        // Query profiles table directly from Supabase to get the exact database name
        try {
          const { data: dbProfile } = await supabase
            .from('profiles')
            .select('full_name, display_name, username')
            .eq('id', session.user.id)
            .maybeSingle();

          if (dbProfile) {
            if (dbProfile.full_name && dbProfile.full_name.trim()) {
              preferredName = dbProfile.full_name.trim();
            } else if (dbProfile.display_name && dbProfile.display_name.trim()) {
              preferredName = dbProfile.display_name.trim();
            }
            if (dbProfile.username && dbProfile.username.trim()) {
              cleanUsername = dbProfile.username.trim();
            }
          }
        } catch (dbErr) {
          console.warn("Error fetching Supabase profile in auth listener:", dbErr);
        }

        const loggedUser: User = {
          id: session.user.id,
          email: session.user.email || '',
          username: cleanUsername,
          preferredName: preferredName
        };

        // ATOMIC STATE RESET: If switching accounts, wipe previous session data before setting new user
        setUser(prev => {
          if (prev && prev.id !== loggedUser.id) {
            setVaultFiles([]);
            setCurrentCaseId(null);
            setCaseJurisdiction(null);
            setCaseStatus('analyzing');
            setMessages([createInitialWelcomeMessage(preferredName)]);
          }
          return loggedUser;
        });

        // Update welcome message dynamically with real name & known jurisdiction
        setMessages(prev => {
          if (prev.length <= 1) {
            return [createInitialWelcomeMessage(preferredName, caseJurisdiction)];
          }
          return prev;
        });

        if (typeof localStorage !== 'undefined') {
          localStorage.setItem('justino_preferred_name', preferredName);
          localStorage.setItem('justino_username', cleanUsername);
        }
        
        // Auto-provision profile and default case in Supabase
        await ensureUserProfileAndCase(session.user.id, session.user.email || '', preferredName);

        setIsAuthInitializing(false);

        // Validación real en servidor del rol administrativo antes de entrar a admin-dashboard
        const isAdminSession = sessionStorage.getItem('justino_admin_active') === 'true';
        
        if (isAdminSession && session.access_token) {
          try {
            const verifyRes = await fetch('/api/v1/admin/verify', {
              headers: { 'Authorization': `Bearer ${session.access_token}` }
            });
            if (verifyRes.ok) {
              setView('admin-dashboard');
            } else {
              sessionStorage.removeItem('justino_admin_active');
              if (view === 'admin-dashboard' || view === 'landing' || view === 'onboarding') {
                setView('dashboard');
              }
            }
          } catch {
            sessionStorage.removeItem('justino_admin_active');
          }
        } else if (view === 'landing' || view === 'onboarding') {
          setView('dashboard');
        }
      } else {
        setIsAuthInitializing(false);

        // ATOMIC CLEANUP only on explicit SIGNED_OUT or invalidation
        if (event === 'SIGNED_OUT') {
          clearAllPendingTurns();
          sessionStorage.removeItem('justino_admin_active');
          setUser(null);
          setCurrentCaseId(null);
          setCaseStatus('analyzing');
          setMessages([createInitialWelcomeMessage()]);
          setVaultFiles([]);
          if (view !== 'landing' && view !== 'onboarding' && view !== 'admin-login') {
            setView('landing');
          }
        }
      }
    });

    return () => {
      subscription.unsubscribe();
    };
  }, [view]);

  // Sincronización de datos del usuario (Cloud First con protección de ciclo de vida)
  useEffect(() => {
    let isCurrent = true;

    // FASE D: No ejecutar consultas de expedientes hasta completar resolución inicial de autenticación
    if (isAuthInitializing) return;

    if (user && user.id && (view === 'dashboard' || view === 'admin-dashboard')) {
        const currentUserId = user.id;

        const fetchCloudData = async () => {
            if (!supabase || !isCurrent) return;

            try {
                // 1. Consultar legal_cases en Supabase como Fuente Única de Verdad
                let activeCaseId = currentCaseId;
                let resolvedJurisdiction = caseJurisdiction;
                const { data: casesData, error: caseError } = await supabase
                    .from('legal_cases')
                    .select('*')
                    .eq('user_id', currentUserId)
                    .order('updated_at', { ascending: false })
                    .limit(1);

                if (!isCurrent || user?.id !== currentUserId) return;

                if (casesData && !caseError && casesData.length > 0) {
                    const activeCase = casesData[0];
                    activeCaseId = activeCase.id;
                    setCurrentCaseId(activeCase.id);
                    resolvedJurisdiction = extractCaseJurisdiction(activeCase);
                    setCaseJurisdiction(resolvedJurisdiction);
                    if (activeCase.status === 'closed') {
                        setCaseStatus('closed');
                    } else if (activeCase.status) {
                        setCaseStatus(activeCase.status as CaseStatus);
                    }
                }

                // 2. Cargar mensajes de conversación aislados por case_id
                let msgQuery = supabase
                    .from('case_messages')
                    .select('*')
                    .eq('user_id', currentUserId);

                if (activeCaseId) {
                    msgQuery = msgQuery.eq('case_id', activeCaseId);
                }

                const { data: msgs, error: msgError } = await msgQuery
                    .order('created_at', { ascending: true });
                
                if (!isCurrent || user?.id !== currentUserId) return;

                if (msgs && !msgError) {
                    if (msgs.length === 0) {
                        setMessages([createInitialWelcomeMessage(user.preferredName || user.username, resolvedJurisdiction)]);
                    } else {
                        const formattedMessages: Message[] = msgs.map(m => ({
                            id: m.id || String(m.created_at),
                            turnId: m.turn_id || undefined,
                            text: m.content || '',
                            sender: m.role === 'user' ? 'user' : 'bot',
                            timestamp: new Date(m.created_at || Date.now()),
                            sources: Array.isArray(m.sources) && m.sources.length > 0
                              ? m.sources.map((s: any) =>
                                  typeof s === 'string'
                                    ? { title: s, uri: s.startsWith('http') ? s : '#' }
                                    : { title: s?.title || s?.uri || '', uri: s?.uri || '#' }
                                ).filter((s: any) => s.title)
                              : undefined
                        }));
                        setMessages(formattedMessages);
                    }
                } else if (!msgError) {
                    setMessages([createInitialWelcomeMessage(user.preferredName || user.username, resolvedJurisdiction)]);
                }

                // 3. Cargar documentos de la Bóveda filtrados estrictamente por case_id si existe expediente activo
                let filesQuery = supabase
                    .from('case_vault_documents')
                    .select('*')
                    .eq('user_id', currentUserId);

                if (activeCaseId) {
                    filesQuery = filesQuery.eq('case_id', activeCaseId);
                }

                const { data: files, error: fileError } = await filesQuery.order('created_at', { ascending: false });

                if (!isCurrent || user?.id !== currentUserId) return;

                if (files && !fileError && files.length > 0) {
                    const formattedFiles: VaultFile[] = files.map(f => {
                        let ver = f.version || 1;
                        let stat: 'current' | 'superseded' | 'archived' = f.status || 'current';
                        let orig: 'generated' | 'uploaded' = (f.origin || 'generated') as any;

                        if (Array.isArray(f.requirements)) {
                            f.requirements.forEach((r: any) => {
                                if (typeof r === 'string') {
                                    if (r.startsWith('version:')) ver = Number(r.split(':')[1]) || ver;
                                    if (r.startsWith('status:')) stat = (r.split(':')[1] as any) || stat;
                                    if (r.startsWith('origin:')) orig = (r.split(':')[1] as any) || orig;
                                }
                            });
                        }

                        return {
                            id: f.id,
                            name: f.title,
                            type: f.type || 'application/pdf',
                            content: f.legal_content,
                            url: f.url,
                            origin: orig,
                            version: ver,
                            status: stat,
                            isLatest: stat === 'current',
                            date: f.created_at
                        };
                    });
                    setVaultFiles(formattedFiles);
                } else if (!fileError) {
                    setVaultFiles([]);
                }
            } catch (e) {
                if (isCurrent) {
                    console.error("Sync Error:", e);
                }
            }
        };

        fetchCloudData();
    }

    return () => {
      isCurrent = false;
    };
  }, [user?.id, view, isAuthInitializing]);

  const handleCaseClosed = async () => {
    if (currentCaseId && user?.id) {
      await closeCase(currentCaseId, user.id);
    }
    setCaseStatus('closed');
  };

  const handleCreateNewCase = async () => {
    if (!user?.id) return;
    const newCase = await createNewCase(user.id, `Expediente de ${user.preferredName || user.username || 'Principal'}`);
    if (newCase?.id) {
      setCurrentCaseId(newCase.id);
      setCaseJurisdiction(null);
      setCaseStatus('analyzing');
      setMessages([createInitialWelcomeMessage(user.preferredName || user.username)]);
      setVaultFiles([]);
    }
  };

  const handleStart = () => {
    setView('onboarding');
    // Modo de prueba temporal: el pago de Stripe está deshabilitado para pruebas de uso
    // Al hacer clic en empezar mi caso, lleva directamente a la creación de usuario
    setOnboardingStep(2);
  };

  const handleLoginClick = () => {
    setShowLoginModal(true);
  };

  const cancelLogin = () => {
    setShowLoginModal(false);
  };

  const handleLoginSuccess = (loggedUser?: User) => {
    if (loggedUser) {
      setUser(loggedUser);
    }
    setShowLoginModal(false);
    setView('dashboard');
  };

  const completeOnboarding = (testUser?: User) => {
    const activeUser = testUser || user || {
      id: 'user_' + Date.now(),
      email: 'usuario@justino.app',
      username: 'usuario'
    };
    
    setUser(activeUser);
    
    // Clear URL query parameters cleanly
    if (typeof window !== 'undefined' && window.location.search) {
      window.history.replaceState({}, document.title, window.location.pathname);
    }

    setView('dashboard');

    if (activeUser.id && activeUser.email) {
      ensureUserProfileAndCase(activeUser.id, activeUser.email, activeUser.preferredName).catch(console.warn);
    }
  };

  const handleLogout = async () => {
    try {
      clearAllPendingTurns();
      sessionStorage.removeItem('justino_admin_active');
      sessionStorage.clear();
      
      // Clean up Supabase tokens & local vault caches from localStorage
      if (typeof localStorage !== 'undefined') {
        const keysToRemove: string[] = [];
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (
            key && (
              key.startsWith('sb-') || 
              key.includes('supabase') || 
              key.startsWith('justino_session') ||
              key.startsWith('justino_pending_turn_') ||
              key === 'justino_local_vault' ||
              key === 'justino_summary' ||
              key === 'justino_preferred_name' ||
              key === 'justino_username' ||
              key === 'justino_access_token'
            )
          ) {
            keysToRemove.push(key);
          }
        }
        keysToRemove.forEach(k => localStorage.removeItem(k));
      }

      if (supabase) {
        await supabase.auth.signOut().catch((err) => {
          console.warn("Supabase signOut notice:", err);
        });
      }
    } catch (err) {
      console.warn("Logout error handled gracefully:", err);
    } finally {
      setUser(null);
      setCurrentCaseId(null);
      setCaseStatus('analyzing');
      setMessages([createInitialWelcomeMessage()]);
      setVaultFiles([]);
      setView('landing');
    }
  };

  const handleAdminLogout = async () => {
    try {
      clearAllPendingTurns();
      sessionStorage.removeItem('justino_admin_active');
      sessionStorage.clear();
      localStorage.removeItem('justino_access_token');
      if (supabase) {
        await supabase.auth.signOut().catch(() => {});
      }
    } catch (err) {
      console.warn("Admin logout notice:", err);
    } finally {
      setUser(null);
      setShowLoginModal(false);
      setView('landing');
    }
  };

  const handleNewMessage = (msg: Message) => {
    // La persistencia autoritativa en case_messages ocurre únicamente de forma transaccional en el backend (/api/v1/chat)
    setMessages(prev => {
      if (prev.some(m => m.id === msg.id)) {
        return prev;
      }
      return [...prev, msg];
    });
  };

  // Limpiar residuo de caché local heredado en caso de existir
  useEffect(() => {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem('justino_local_vault');
      }
    } catch (e) {
      console.warn("Notice clearing local vault cache", e);
    }
  }, []);

  const handleAddFile = async (name: string, type: string, content: string, origin: 'generated' | 'uploaded' = 'generated') => {
    // 1. Optimistic Update (en memoria)
    const tempId = 'vault-' + Date.now() + '-' + Math.random().toString(36).substring(2, 7);
    const tempFile: VaultFile = {
      id: tempId,
      name,
      type,
      date: new Date().toISOString(),
      content,
      origin
    };

    setVaultFiles(prev => [tempFile, ...prev]);

    // 2. Cloud Persistence en Supabase (asociado obligatoriamente al caso)
    if (user?.id) {
        try {
            let targetCaseId = currentCaseId;
            if (!targetCaseId && supabase) {
              const { data: cData } = await supabase
                .from('legal_cases')
                .select('id')
                .eq('user_id', user.id)
                .order('updated_at', { ascending: false })
                .limit(1);
              if (cData && cData.length > 0) {
                targetCaseId = cData[0].id;
                setCurrentCaseId(targetCaseId);
              }
            }

            if (!targetCaseId) {
              console.warn("No hay un expediente activo para asociar el documento en Bóveda.");
              return;
            }

            const savedFile = await uploadToVault(user.id, name, type, content, origin, targetCaseId);
            if (savedFile) {
                // Replace temp with real cloud data
                setVaultFiles(prev => {
                  return prev.map(f => f.id === tempId ? {
                    id: savedFile.id,
                    name: savedFile.title || name,
                    type: savedFile.type || type,
                    date: savedFile.created_at,
                    content: savedFile.legal_content || content,
                    url: savedFile.url,
                    origin: (savedFile.origin || origin) as any,
                    version: savedFile.version,
                    status: savedFile.status,
                    isLatest: savedFile.is_latest
                  } : f);
                });
            }
        } catch (error) {
            console.warn("Conservando archivo en Bóveda local debido a límite/ausencia de nube:", error);
            // MANTENER tempFile en local state para que NUNCA desaparezca de la Bóveda del usuario
        }
    }
  };

  const hasExistingSession = !!user;

  return (
    <>
      {(view === 'landing' || view === 'onboarding') && (
        isPreviousLanding ? (
          <LandingPage 
            onStart={handleStart} 
            onLogin={handleLoginClick}
            onAdminAccess={() => setView('admin-login')} 
            hasExistingSession={hasExistingSession} 
          />
        ) : (
          <LandingPageV2 
            onStart={handleStart} 
            onLogin={handleLoginClick}
            onAdminAccess={() => setView('admin-login')} 
            hasExistingSession={hasExistingSession} 
          />
        )
      )}

      {showLoginModal && (
        <LoginModal onSuccess={handleLoginSuccess} onClose={cancelLogin} />
      )}

      {view === 'onboarding' && (
        <OnboardingModal 
          onComplete={completeOnboarding} 
          onClose={() => setView('landing')} 
          initialStep={onboardingStep}
        />
      )}

      {view === 'dashboard' && (
        <Dashboard 
          user={user || { id: 'user_active', email: 'usuario@justino.app', username: 'Usuario' }} 
          messages={messages} 
          vaultFiles={vaultFiles}
          caseStatus={caseStatus}
          currentCaseId={currentCaseId}
          caseJurisdiction={caseJurisdiction}
          onCloseCase={handleCaseClosed}
          onNewCase={handleCreateNewCase}
          onNewMessage={handleNewMessage}
          onAddFile={handleAddFile}
          onLogout={handleLogout}
        />
      )}

      {view === 'admin-login' && (
          <AdminLogin 
            onSuccess={() => {
              sessionStorage.setItem('justino_admin_active', 'true');
              setView('admin-dashboard');
            }} 
            onClose={() => setView('landing')} 
          />
      )}

      {view === 'admin-dashboard' && (
          <AdminDashboard onLogout={handleAdminLogout} />
      )}
    </>
  );
}

export default App;
