import express from "express";
import path from "path";
import crypto from "crypto";
import cors from "cors";
import { generateResponse, extractCandidateFacts, evaluateInformationSufficiency } from "./services/ai-provider";
import { resolveContradictionProtocol } from "./services/contradiction-engine";
import { evaluateComprehensiveSufficiency } from "./services/sufficiency-engine";
import { knowledgeBase } from "./services/knowledge-base";
import {
  evaluateIncrementalUpdate,
  generateMasterMarkdown,
  reconstructMarkdownFromState,
  computeContentHash
} from "./services/master-memory-service";
import { validateDocumentContent } from "./services/document-validation";
import { setupBlogRoutes } from "./lib/blog";
import { config } from "./config";
import rateLimit from 'express-rate-limit';

const app = express();
const PORT = 3000;

// trust proxy is important for Cloud Run/container environments to get real user IP
app.set('trust proxy', 1);

// Middleware to ensure socket and connection exist in all environments (Vercel, Lambda, Cloud Run)
app.use((req, res, next) => {
  if (!req.socket) {
    const forwarded = req.headers?.['x-forwarded-for'];
    const ip = (typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : '') || '127.0.0.1';
    (req as any).socket = { remoteAddress: ip };
  } else if (!req.socket.remoteAddress) {
    (req.socket as any).remoteAddress = '127.0.0.1';
  }
  if (!req.connection) {
    (req as any).connection = req.socket;
  }
  next();
});

const debugLog = (msg: string) => {
  console.log(`[${new Date().toISOString()}] ${msg}`);
};

app.use(cors());

// Safe IP extractor that never throws or crashes on serverless runtimes
const getClientIp = (req: any): string => {
  try {
    const forwarded = req.headers?.['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.length > 0) {
      return forwarded.split(',')[0].trim();
    }
    if (Array.isArray(forwarded) && forwarded.length > 0) {
      return String(forwarded[0]).split(',')[0].trim();
    }
    return (
      req.headers?.['x-real-ip'] ||
      req.socket?.remoteAddress ||
      req.connection?.remoteAddress ||
      '127.0.0.1'
    );
  } catch {
    return '127.0.0.1';
  }
};

// --- RATE LIMITERS ---

const standardLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100,
  keyGenerator: (req) => getClientIp(req),
  validate: { trustProxy: false, xForwardedForHeader: false, default: false },
  message: { error: "Demasiadas peticiones. Intenta de nuevo en 15 minutos." },
  standardHeaders: true,
  legacyHeaders: false,
});

const aiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 200, // 200 chat messages per 15 mins for smooth conversational flow
  keyGenerator: (req) => getClientIp(req),
  validate: { trustProxy: false, xForwardedForHeader: false, default: false },
  message: { error: "Has alcanzado el límite de consultas de IA. Espera unos minutos." },
  standardHeaders: true,
  legacyHeaders: false,
});

const paymentLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10, // 10 payment attempts per hour
  keyGenerator: (req) => getClientIp(req),
  validate: { trustProxy: false, xForwardedForHeader: false, default: false },
  message: { error: "Límite de intentos de pago alcanzado. Intenta más tarde." },
  standardHeaders: true,
  legacyHeaders: false,
});

// Apply standard limit to all API routes
app.use("/api/", standardLimiter);

const getSupabaseAdminClient = async () => {
  const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || config.supabaseUrl;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) return null;
  const { createClient } = await import("@supabase/supabase-js");
  return createClient(supabaseUrl, serviceRoleKey);
};

const normalizeRealJurisdiction = (val?: string | null): string | null => {
  if (!val || typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (
    !trimmed ||
    trimmed.toLowerCase() === 'por definir' ||
    trimmed.toLowerCase() === 'nacional / méxico' ||
    trimmed.toLowerCase() === 'nacional / mexico' ||
    trimmed.toLowerCase() === 'nacional / por definir'
  ) {
    return null;
  }
  return trimmed;
};

const normalizeSourcesArray = (sources: any): string[] => {
  if (!Array.isArray(sources)) return [];
  return sources
    .map((s: any) => {
      if (typeof s === 'string') return s.trim();
      if (s && typeof s === 'object') {
        const uri = s.uri || s.url || '';
        const title = s.title || '';
        if (uri && title) return `${title} (${uri})`;
        return String(uri || title || '').trim();
      }
      return '';
    })
    .filter((s: string) => s.length > 0);
};

const isMissingSqlV3Error = (err: any): boolean => {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || err.details || '');
  return (
    code === 'PGRST202' ||
    code === '42883' ||
    code === '42703' ||
    msg.includes('persist_case_turn_v3') ||
    msg.includes('persist_case_state_update_v3') ||
    msg.includes('state_revision') ||
    msg.includes('turn_id')
  );
};

const isRevisionConflictError = (err: any): boolean => {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || err.details || '');
  return code === '40001' || msg.includes('REVISION_CONFLICT');
};

const isTurnContentMismatchError = (err: any): boolean => {
  if (!err) return false;
  const msg = String(err.message || err.details || '');
  return msg.includes('TURN_CONTENT_MISMATCH');
};

const createCanonicalInitialStructuredState = (
  cleanCity: string | null = null,
  cleanState: string | null = null
) => ({
  identity: {
    full_name: null,
    address: null,
    city: cleanCity,
    state: cleanState,
    postal_code: null
  },
  jurisdiction: {
    country: "México",
    state: cleanState,
    city: cleanCity,
    judicial_district: null,
    authority: null,
    confirmed: Boolean(cleanState)
  },
  participants: [],
  facts: {
    confirmed: [],
    alleged: [],
    unknown: [],
    contradictions: []
  },
  evidence: [],
  dates: [],
  amounts: [],
  strategy: {
    current: null,
    reason: null,
    alternatives: [],
    pending_questions: []
  },
  actions: [],
  decisions: [],
  document_state: {
    current_documents: [],
    pending_documents: []
  }
});

const resolveOwnedCase = async (
  supabaseAdmin: any,
  userId: string,
  caseId?: string | null
): Promise<{ caseRecord?: any; status?: number; error?: string; code?: string }> => {
  if (caseId) {
    const { data: specificCase, error: specErr } = await supabaseAdmin
      .from('legal_cases')
      .select('*')
      .eq('id', caseId)
      .maybeSingle();

    if (specErr || !specificCase) {
      return { status: 404, error: "Expediente no encontrado.", code: "CASE_NOT_FOUND" };
    }
    if (specificCase.user_id !== userId) {
      return {
        status: 403,
        error: "Acceso denegado: no eres el propietario de este expediente.",
        code: "FORBIDDEN"
      };
    }
    return { caseRecord: specificCase };
  }

  const { data: cases, error } = await supabaseAdmin
    .from('legal_cases')
    .select('*')
    .eq('user_id', userId)
    .order('updated_at', { ascending: false })
    .limit(1);

  if (error || !cases || cases.length === 0) {
    return { status: 404, error: "Expediente no encontrado para este usuario.", code: "CASE_NOT_FOUND" };
  }
  return { caseRecord: cases[0] };
};

// --- AUTH MIDDLEWARES ---

const authMiddleware = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const authHeader = req.headers.authorization;

  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) {
      try {
        const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || config.supabaseUrl;
        const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
        const supabaseAnonKey = process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || config.supabaseAnonKey;
        const keyToUse = serviceRoleKey || supabaseAnonKey;

        if (supabaseUrl && keyToUse) {
          const { createClient } = await import("@supabase/supabase-js");
          const supabase = createClient(supabaseUrl, keyToUse);

          const { data: { user }, error } = await supabase.auth.getUser(token);

          if (!error && user) {
            (req as any).user = user;
            return next();
          }
        }
      } catch (err: any) {
        console.warn("Auth Middleware Token Validation:", err?.message || err);
      }
    }
  }

  // Nunca autenticar mediante headers manipulables (ej. x-user-id) sin JWT verificado
  return res.status(401).json({
    error: "No autorizado. Se requiere un token Bearer válido de sesión.",
    code: "UNAUTHORIZED"
  });
};

const isAdminMiddleware = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const user = (req as any).user;

  if (!user?.id) {
    return res.status(401).json({
      error: "No autorizado. Se requiere sesión autenticada.",
      code: "UNAUTHORIZED"
    });
  }

  let isRoleAdmin = false;
  try {
    const supabaseAdmin = await getSupabaseAdminClient();
    if (supabaseAdmin) {
      const { data: profile, error: profErr } = await supabaseAdmin
        .from('profiles')
        .select('role')
        .eq('id', user.id)
        .maybeSingle();

      if (!profErr && String(profile?.role || '').toLowerCase() === 'admin') {
        isRoleAdmin = true;
      }
    }
  } catch (err) {
    console.warn("[SECURITY] Error validando rol administrativo en profiles:", err);
  }

  if (!isRoleAdmin) {
    console.warn(`[SECURITY] Acceso administrativo denegado (profiles.role != 'admin') para usuario: ${user.id}`);
    return res.status(403).json({
      error: "Acceso denegado. Se requiere rol administrativo autorizado en profiles.role.",
      code: "INSUFFICIENT_PERMISSIONS"
    });
  }

  next();
};

// --- WEBHOOK STRIPE MEJORADO (RAW BODY HANDLER - MUST BE BEFORE express.json) ---

app.post("/api/v1/webhooks/stripe", express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const stripeKey = process.env.STRIPE_SECRET_KEY;
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

    if (!stripeKey || stripeKey.includes('placeholder') || stripeKey.includes('sk_test_...') || !webhookSecret) {
      console.error("[STRIPE WEBHOOK] Credenciales STRIPE_SECRET_KEY o STRIPE_WEBHOOK_SECRET no configuradas.");
      return res.status(500).json({ error: "Configuración de webhook de Stripe no disponible en el servidor." });
    }

    const Stripe = (await import("stripe")).default;
    const stripe = new Stripe(stripeKey.trim());
    const sig = req.headers['stripe-signature'];

    if (!sig) {
      return res.status(400).send("Webhook Error: Missing stripe-signature header");
    }

    const event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret.trim());

    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      const session = event.data.object as any;
      const emailRaw = session.customer_details?.email || session.metadata?.email || session.customer_email;
      const email = emailRaw ? String(emailRaw).trim().toLowerCase() : null;

      if (!email) {
        console.warn("[STRIPE WEBHOOK] Checkout session sin correo electrónico:", session.id);
        return res.json({ received: true, warning: "No email associated" });
      }

      const isPaymentConfirmed =
        session.payment_status === 'paid' ||
        session.payment_status === 'no_payment_required' ||
        event.type === 'checkout.session.async_payment_succeeded';

      console.log(`[STRIPE WEBHOOK] Evento ${event.type} para ${email} (payment_status=${session.payment_status}, confirmed=${isPaymentConfirmed})`);

      const supabaseAdmin = await getSupabaseAdminClient();

      if (supabaseAdmin) {
        // 1. Buscar perfil existente por email (sin crear registros huérfanos inválidos si FK requiere auth.users)
        let profileId: string | null = null;
        const { data: existingProfile } = await supabaseAdmin
          .from('profiles')
          .select('id, has_active_access')
          .eq('email', email)
          .maybeSingle();

        if (existingProfile?.id) {
          profileId = existingProfile.id;
          const profileUpdate: Record<string, any> = {
            updated_at: new Date().toISOString()
          };
          if (isPaymentConfirmed) {
            profileUpdate.has_active_access = true;
          }
          if (session.customer) {
            profileUpdate.stripe_customer_id = String(session.customer);
          }
          const { error: profUpdateErr } = await supabaseAdmin
            .from('profiles')
            .update(profileUpdate)
            .eq('id', profileId);
          if (profUpdateErr) {
            console.warn("[STRIPE WEBHOOK] Error actualizando perfil:", profUpdateErr.message);
          }
        }

        // 2. Asegurar caso inicial solo si el perfil existe y aún no tiene expediente
        if (profileId && isPaymentConfirmed) {
          try {
            const { data: existingCases } = await supabaseAdmin
              .from('legal_cases')
              .select('id')
              .eq('user_id', profileId)
              .limit(1);

            if (!existingCases || existingCases.length === 0) {
              const { error: caseInsertErr } = await supabaseAdmin
                .from('legal_cases')
                .insert([{
                  user_id: profileId,
                  title: 'Expediente Legal Principal',
                  case_type: 'general',
                  status: 'active',
                  state_jurisdiction: 'Por definir',
                  city_jurisdiction: 'Por definir',
                  structured_state: createCanonicalInitialStructuredState(),
                  state_revision: 0,
                  updated_at: new Date().toISOString()
                }]);
              if (caseInsertErr) {
                console.warn("[STRIPE WEBHOOK] Error al asegurar expediente en legal_cases:", caseInsertErr.message);
              }
            }
          } catch (caseErr) {
            console.warn("[STRIPE WEBHOOK] Error al asegurar expediente en legal_cases:", caseErr);
          }
        }

        // 3. Registrar orden idempotente en public.orders compatible con amount_total INTEGER en producción
        const subtotalPesos = session.amount_subtotal != null ? Math.round(session.amount_subtotal / 100) : 480;
        const totalPesos = session.amount_total != null ? Math.round(session.amount_total / 100) : 0;
        const discountPesos = session.total_details?.amount_discount != null
          ? Math.round(session.total_details.amount_discount / 100)
          : (totalPesos === 0 ? subtotalPesos : 0);
        const isCoupon100 =
          session.payment_status === 'no_payment_required' ||
          (isPaymentConfirmed && totalPesos === 0) ||
          discountPesos >= subtotalPesos;
        const isRealRevenue = isPaymentConfirmed && !isCoupon100 && totalPesos > 0;
        const couponCode =
          session.total_details?.breakdown?.discounts?.[0]?.discount?.coupon?.id ||
          session.discounts?.[0]?.coupon?.id ||
          null;

        let paymentMethodType = isCoupon100 ? 'coupon_100' : 'card';
        if (!isCoupon100) {
          if (session.payment_method_types?.includes('oxxo')) paymentMethodType = 'oxxo';
          else if (session.payment_method_types?.includes('customer_balance')) paymentMethodType = 'spei';
        }

        const baseOrderPayload = {
          user_id: profileId,
          stripe_session_id: session.id,
          stripe_payment_intent_id: session.payment_intent ? String(session.payment_intent) : null,
          stripe_product_id: 'prod_Tc8CPnxlKG0Yrm',
          customer_email: email,
          customer_name: session.customer_details?.name || email.split('@')[0],
          amount_subtotal: subtotalPesos,
          amount_discount: discountPesos,
          amount_paid: isRealRevenue ? totalPesos : 0,
          amount_total: totalPesos,
          currency: (session.currency || 'mxn').toUpperCase(),
          payment_status: session.payment_status || (isCoupon100 ? 'no_payment_required' : 'unpaid'),
          payment_method_type: paymentMethodType,
          coupon_applied: couponCode,
          is_real_revenue: isRealRevenue
        };

        const fullOrderPayload = {
          ...baseOrderPayload,
          metadata: {
            webhook_event_id: event.id,
            webhook_event_type: event.type,
            stripe_amount_subtotal_cents: session.amount_subtotal ?? null,
            stripe_amount_total_cents: session.amount_total ?? null,
            stripe_amount_discount_cents: session.total_details?.amount_discount ?? null
          }
        };

        let { error: orderError } = await supabaseAdmin
          .from('orders')
          .upsert([fullOrderPayload], { onConflict: 'stripe_session_id' });

        if (orderError && String(orderError.message || '').includes('metadata')) {
          const retryRes = await supabaseAdmin
            .from('orders')
            .upsert([baseOrderPayload], { onConflict: 'stripe_session_id' });
          orderError = retryRes.error;
        }

        if (orderError) {
          console.error("[STRIPE WEBHOOK] Error al registrar orden en public.orders:", orderError);
        } else {
          console.log(`[STRIPE WEBHOOK] Orden auditada en public.orders para ${email} (Real: ${isRealRevenue ? `$${totalPesos}` : isCoupon100 ? 'CUPÓN 100%' : 'PENDIENTE'})`);
        }
      } else {
        console.warn("[STRIPE WEBHOOK] Variables SUPABASE_SERVICE_ROLE_KEY no configuradas en el servidor.");
      }
    }

    res.json({ received: true });
  } catch (err: any) {
    console.error(`[STRIPE WEBHOOK ERROR]: ${err.message}`);
    res.status(400).send(`Webhook Error: ${err.message}`);
  }
});

// JSON Body Parser for all remaining API routes
app.use(express.json({ limit: '50mb' }));

// Logging middleware
app.use((req, res, next) => {
  if (req.url !== '/api/health') {
    debugLog(`${req.method} ${req.url}`);
  }
  next();
});

// --- ADMIN STATS & VERIFY ---

// --- USER DIRECT REGISTRATION & ACTIVATION (Strict Non-Takeover & Payment Verification) ---
app.post("/api/v1/auth/register", async (req, res) => {
  try {
    const { username, password, preferred_name, payment_email, stripe_session_id } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: "Nombre de usuario y contraseña son requeridos." });
    }

    const cleanUsername = String(username).trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '');
    const cleanPassword = String(password).trim();
    const cleanPreferredName = preferred_name ? String(preferred_name).trim() : cleanUsername;
    const cleanEmail = payment_email ? String(payment_email).trim().toLowerCase() : '';
    const cleanStripeSessionId = stripe_session_id ? String(stripe_session_id).trim() : '';
    const authEmail = `${cleanUsername}@justino.app`;

    if (cleanUsername.length < 3) {
      return res.status(400).json({ error: "El nombre de usuario debe contener al menos 3 caracteres." });
    }
    if (cleanPassword.length < 6) {
      return res.status(400).json({ error: "La contraseña debe contener al menos 6 caracteres." });
    }

    const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || config.supabaseUrl;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const anonKey = process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || config.supabaseAnonKey;

    if (!supabaseUrl || (!serviceRoleKey && !anonKey)) {
      return res.status(503).json({ error: "Servicio de autenticación no configurado." });
    }

    let userId: string | null = null;
    let hasVerifiedAccess = false;
    let verifiedStripeCustomerId: string | null = null;

    if (serviceRoleKey) {
      const { createClient } = await import("@supabase/supabase-js");
      const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey);

      const { data: listData } = await supabaseAdmin.auth.admin.listUsers();
      const existing = (listData?.users as any[])?.find(
        (u: any) =>
          u.email?.toLowerCase() === authEmail.toLowerCase() ||
          u.user_metadata?.username?.toLowerCase() === cleanUsername
      );

      if (existing) {
        // NUNCA sobrescribir la contraseña de una cuenta existente
        return res.status(409).json({
          error: "Este nombre de usuario ya está registrado. Inicia sesión con tu contraseña o elige otro usuario.",
          code: "USER_ALREADY_EXISTS"
        });
      }

      const { data: newUser, error: createErr } = await supabaseAdmin.auth.admin.createUser({
        email: authEmail,
        password: cleanPassword,
        email_confirm: true,
        user_metadata: {
          username: cleanUsername,
          preferred_name: cleanPreferredName,
          payment_email: cleanEmail
        }
      });

      if (createErr || !newUser?.user) {
        console.error("[AUTH REGISTER] Supabase createUser error:", createErr);
        return res.status(400).json({
          error: createErr?.message || "No fue posible crear el usuario."
        });
      }

      userId = newUser.user.id;

      // Verificar pago real en Stripe o en public.orders antes de activar has_active_access
      const stripeKey = process.env.STRIPE_SECRET_KEY;
      if (cleanStripeSessionId && stripeKey && !stripeKey.includes('placeholder') && !stripeKey.includes('sk_test_...')) {
        try {
          const Stripe = (await import("stripe")).default;
          const stripe = new Stripe(stripeKey.trim());
          const session = await stripe.checkout.sessions.retrieve(cleanStripeSessionId);
          if (session.payment_status === 'paid' || session.payment_status === 'no_payment_required') {
            hasVerifiedAccess = true;
            verifiedStripeCustomerId = session.customer ? String(session.customer) : null;
          }
        } catch (stripeErr: any) {
          console.warn("[AUTH REGISTER] Error verificando sesión Stripe:", stripeErr?.message || stripeErr);
        }
      }

      if (!hasVerifiedAccess && cleanEmail) {
        try {
          const { data: paidOrder } = await supabaseAdmin
            .from('orders')
            .select('id, payment_status')
            .eq('customer_email', cleanEmail)
            .in('payment_status', ['paid', 'no_payment_required'])
            .limit(1)
            .maybeSingle();

          if (paidOrder?.id) {
            hasVerifiedAccess = true;
            await supabaseAdmin
              .from('orders')
              .update({ user_id: userId })
              .eq('customer_email', cleanEmail)
              .is('user_id', null);
          }
        } catch (orderLookupErr) {
          console.warn("[AUTH REGISTER] Order lookup notice:", orderLookupErr);
        }
      }

      if (cleanStripeSessionId && hasVerifiedAccess) {
        try {
          await supabaseAdmin
            .from('orders')
            .update({ user_id: userId })
            .eq('stripe_session_id', cleanStripeSessionId)
            .is('user_id', null);
        } catch (_) {}
      }

      const profilePayload: Record<string, any> = {
        id: userId,
        email: cleanEmail || authEmail,
        full_name: cleanPreferredName,
        display_name: cleanPreferredName,
        username: cleanUsername,
        role: 'client',
        has_active_access: hasVerifiedAccess,
        updated_at: new Date().toISOString()
      };
      if (verifiedStripeCustomerId) {
        profilePayload.stripe_customer_id = verifiedStripeCustomerId;
      }

      await supabaseAdmin.from('profiles').upsert(profilePayload, { onConflict: 'id' });

      const { data: existingAdminCases } = await supabaseAdmin
        .from('legal_cases')
        .select('id')
        .eq('user_id', userId)
        .limit(1);

      if (!existingAdminCases || existingAdminCases.length === 0) {
        await supabaseAdmin.from('legal_cases').insert([{
          user_id: userId,
          title: `Expediente de ${cleanPreferredName || cleanUsername}`,
          case_type: 'general',
          status: 'active',
          state_jurisdiction: 'Por definir',
          city_jurisdiction: 'Por definir',
          structured_state: createCanonicalInitialStructuredState(),
          state_revision: 0,
          updated_at: new Date().toISOString()
        }]);
      }
    } else if (anonKey) {
      const { createClient } = await import("@supabase/supabase-js");
      const clientSupabase = createClient(supabaseUrl, anonKey);

      const { data: signUpData, error: signUpErr } = await clientSupabase.auth.signUp({
        email: authEmail,
        password: cleanPassword,
        options: {
          data: {
            username: cleanUsername,
            preferred_name: cleanPreferredName,
            payment_email: cleanEmail
          }
        }
      });

      if (signUpErr || !signUpData?.user) {
        const msg = String(signUpErr?.message || '');
        const isDuplicate = msg.toLowerCase().includes('already registered') || signUpErr?.status === 422;
        return res.status(isDuplicate ? 409 : 400).json({
          error: isDuplicate
            ? "Este nombre de usuario ya está registrado. Inicia sesión con tu contraseña."
            : (signUpErr?.message || "No fue posible registrar el usuario.")
        });
      }

      userId = signUpData.user.id;
    }

    let userSession: any = null;
    if (anonKey) {
      try {
        const { createClient } = await import("@supabase/supabase-js");
        const clientSupabase = createClient(supabaseUrl, anonKey);
        const { data: signData } = await clientSupabase.auth.signInWithPassword({
          email: authEmail,
          password: cleanPassword
        });
        if (signData?.session) {
          userSession = signData.session;
        }
      } catch (signErr) {
        console.warn("[AUTH REGISTER] Auto sign-in warning:", signErr);
      }
    }

    res.json({
      success: true,
      user: {
        id: userId,
        email: cleanEmail || authEmail,
        username: cleanUsername,
        preferredName: cleanPreferredName,
        hasActiveAccess: hasVerifiedAccess
      },
      session: userSession,
      authEmail
    });
  } catch (err: any) {
    console.error("[AUTH REGISTER ERROR]:", err);
    res.status(500).json({ error: err.message || "Error al registrar usuario." });
  }
});

// --- USER DIRECT LOGIN (Strict Password Verification — Never Overwrite Passwords) ---
app.post("/api/v1/auth/login", async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: "Nombre de usuario y clave son requeridos." });
    }

    const rawIdentifier = String(username).trim();
    const cleanUsername = rawIdentifier.toLowerCase().replace(/[^a-z0-9_.-]/g, '');
    const cleanPassword = String(password).trim();
    const authEmail = rawIdentifier.includes('@') ? rawIdentifier.toLowerCase() : `${cleanUsername}@justino.app`;

    const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || config.supabaseUrl;
    const anonKey = process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || config.supabaseAnonKey;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!supabaseUrl || !anonKey) {
      return res.status(503).json({ error: "Servicio de autenticación no configurado." });
    }

    const { createClient } = await import("@supabase/supabase-js");

    const timeoutPromise = new Promise<{ error: string }>((resolve) => {
      setTimeout(() => resolve({ error: 'TIMEOUT' }), 4500);
    });

    const loginPromise = (async () => {
      const supabasePublic = createClient(supabaseUrl, anonKey);
      const { data, error } = await supabasePublic.auth.signInWithPassword({
        email: authEmail,
        password: cleanPassword,
      });

      if (!error && data?.user && data?.session) {
        const userMeta = data.user.user_metadata || {};
        let preferredName = userMeta.preferred_name || userMeta.name || userMeta.username || cleanUsername;
        let resolvedUsername = userMeta.username || cleanUsername;

        if (serviceRoleKey) {
          const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey);
          const { data: profile } = await supabaseAdmin
            .from('profiles')
            .select('display_name, full_name, username')
            .eq('id', data.user.id)
            .maybeSingle();
          if (profile) {
            preferredName = profile.display_name || profile.full_name || preferredName;
            resolvedUsername = profile.username || resolvedUsername;
          }
        }

        return {
          success: true,
          user: {
            id: data.user.id,
            email: data.user.email || authEmail,
            username: resolvedUsername,
            preferredName: preferredName
          },
          session: data.session
        };
      }

      // Si el usuario ingresó su correo de pago u otro identificador, resolver su auth email real y validar contraseña SIN modificarla
      if (serviceRoleKey) {
        const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey);
        const { data: listData } = await supabaseAdmin.auth.admin.listUsers();
        const found = (listData?.users as any[])?.find((u: any) =>
          u.email?.toLowerCase() === rawIdentifier.toLowerCase() ||
          u.user_metadata?.username?.toLowerCase() === cleanUsername ||
          u.user_metadata?.payment_email?.toLowerCase() === rawIdentifier.toLowerCase()
        );

        if (found?.email && found.email.toLowerCase() !== authEmail.toLowerCase()) {
          const { data: signData, error: signErr } = await supabasePublic.auth.signInWithPassword({
            email: found.email,
            password: cleanPassword
          });

          if (!signErr && signData?.user && signData?.session) {
            const { data: profile } = await supabaseAdmin
              .from('profiles')
              .select('display_name, full_name, username')
              .eq('id', found.id)
              .maybeSingle();

            const preferredName =
              profile?.display_name ||
              profile?.full_name ||
              found.user_metadata?.preferred_name ||
              found.user_metadata?.username ||
              cleanUsername;

            return {
              success: true,
              user: {
                id: found.id,
                email: found.email,
                username: profile?.username || found.user_metadata?.username || cleanUsername,
                preferredName
              },
              session: signData.session,
              authEmail: found.email
            };
          }
        }
      }

      return { error: 'INVALID_CREDENTIALS' };
    })();

    const result: any = await Promise.race([loginPromise, timeoutPromise]);

    if (result?.success && result?.user) {
      return res.json(result);
    }

    if (result?.error === 'INVALID_CREDENTIALS') {
      return res.status(401).json({ error: "Usuario o clave incorrectos. Verifica tus datos.", code: "INVALID_CREDENTIALS" });
    }

    return res.status(401).json({ error: "No fue posible validar las credenciales. Verifica tus datos e intenta de nuevo.", code: "INVALID_CREDENTIALS" });
  } catch (err: any) {
    console.error("[AUTH LOGIN ERROR]:", err);
    res.status(500).json({ error: "Error al procesar acceso. Por favor intenta de nuevo." });
  }
});

// --- UNIFIED ADMIN CONTROL PANEL ENDPOINTS (Supabase Auth + profiles.role = 'admin') ---

app.get("/api/v1/admin/hermes-overview", authMiddleware, isAdminMiddleware, async (req, res) => {
  try {
    const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    let profiles: any[] = [];
    let cases: any[] = [];
    let orders: any[] = [];
    let vaultDocsCount = 0;
    let messagesCount = 0;
    let stripeLiveSales: any[] = [];

    // 1. Fetch Supabase Data
    if (supabaseUrl && serviceRoleKey) {
      try {
        const { createClient } = await import("@supabase/supabase-js");
        const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey);

        const [profilesRes, casesRes, ordersRes, vaultRes, messagesRes] = await Promise.allSettled([
          supabaseAdmin.from('profiles').select('*').order('created_at', { ascending: false }),
          supabaseAdmin.from('legal_cases').select('*').order('created_at', { ascending: false }),
          supabaseAdmin.from('orders').select('*').order('created_at', { ascending: false }),
          supabaseAdmin.from('case_vault_documents').select('id, name, type, created_at, user_id'),
          supabaseAdmin.from('case_messages').select('id, created_at')
        ]);

        if (profilesRes.status === 'fulfilled' && profilesRes.value.data) {
          profiles = profilesRes.value.data;
        }
        if (casesRes.status === 'fulfilled' && casesRes.value.data) {
          cases = casesRes.value.data;
        }
        if (ordersRes.status === 'fulfilled' && ordersRes.value.data) {
          orders = ordersRes.value.data;
        }
        if (vaultRes.status === 'fulfilled' && vaultRes.value.data) {
          vaultDocsCount = vaultRes.value.data.length;
        }
        if (messagesRes.status === 'fulfilled' && messagesRes.value.data) {
          messagesCount = messagesRes.value.data.length;
        }
      } catch (sbErr) {
        console.warn("[HERMES OVERVIEW] Error al consultar Supabase:", sbErr);
      }
    }

    // 2. Query Live Stripe Data if Stripe key is available
    const stripeKey = process.env.STRIPE_SECRET_KEY;
    if (stripeKey && !stripeKey.includes('placeholder')) {
      try {
        const Stripe = (await import("stripe")).default;
        const stripe = new Stripe(stripeKey);

        const sessions = await stripe.checkout.sessions.list({ 
          limit: 100
        });

        stripeLiveSales = (sessions.data || []).map(s => {
          const subtotal = s.amount_subtotal ? s.amount_subtotal / 100 : 480;
          const rawTotal = (s.amount_total !== undefined && s.amount_total !== null) ? s.amount_total / 100 : 0;
          const discount = s.total_details?.amount_discount ? s.total_details.amount_discount / 100 : (rawTotal === 0 ? 480 : 0);
          
          // Strict Stripe Status Evaluation
          const isPaid = s.payment_status === 'paid';
          const isCoupon100 = s.payment_status === 'no_payment_required' || (s.status === 'complete' && rawTotal === 0) || discount >= subtotal;
          const isUnpaid = !isPaid && !isCoupon100;
          const isRealRevenue = isPaid && rawTotal > 0;
          const actualPaid = isRealRevenue ? rawTotal : 0;

          let methodType: 'card' | 'oxxo' | 'spei' | 'coupon_100' = isCoupon100 ? 'coupon_100' : 'card';
          let methodLabel = isCoupon100 ? 'Cupón 100% Descuento' : 'Tarjeta';

          if (isCoupon100) {
            methodType = 'coupon_100';
            methodLabel = 'Cupón 100%';
          } else if (s.payment_method_types?.includes('oxxo')) {
            methodType = 'oxxo';
            methodLabel = 'OXXO Pay';
          } else if (s.payment_method_types?.includes('customer_balance')) {
            methodType = 'spei';
            methodLabel = 'Transferencia SPEI';
          } else {
            methodType = 'card';
            methodLabel = 'Tarjeta Crédito/Débito';
          }

          const anySession = s as any;
          const couponCode = anySession.total_details?.breakdown?.discounts?.[0]?.discount?.coupon?.id || 
            (typeof anySession.discounts?.[0]?.coupon === 'object' ? anySession.discounts?.[0]?.coupon?.id : anySession.discounts?.[0]?.coupon) || 
            (isCoupon100 ? '100% OFF' : null);

          let paymentStatus: string = s.payment_status || 'unpaid';
          if (isPaid) {
            paymentStatus = 'paid';
          } else if (isCoupon100) {
            paymentStatus = 'no_payment_required';
          } else if (s.status === 'expired') {
            paymentStatus = 'expired';
          } else if (s.status === 'open') {
            paymentStatus = 'unpaid_open';
          }

          return {
            id: s.id,
            customer_email: s.customer_details?.email || s.customer_email || 'Cliente Stripe',
            customer_name: s.customer_details?.name || (s.customer_details?.email ? s.customer_details.email.split('@')[0] : 'Usuario Justino'),
            amount_subtotal: subtotal,
            amount_discount: discount,
            amount_paid: actualPaid,
            amount_total: actualPaid,
            currency: (s.currency || 'mxn').toUpperCase(),
            payment_status: paymentStatus,
            payment_method_type: methodType,
            payment_method_label: methodLabel,
            coupon_code: couponCode,
            is_real_revenue: isRealRevenue,
            is_completed: isPaid || isCoupon100,
            stripe_status: s.status,
            created_at: new Date(s.created * 1000).toISOString(),
            source: 'stripe_api'
          };
        });
      } catch (stripeErr) {
        console.warn("[HERMES OVERVIEW] Stripe live list error:", stripeErr);
      }
    }

    // Fallback/combined sales from orders table
    const combinedSalesMap = new Map<string, any>();
    
    // Add Stripe live sales
    stripeLiveSales.forEach(s => combinedSalesMap.set(s.id, s));

    // Add Supabase recorded orders
    orders.forEach(o => {
      const key = o.stripe_session_id || o.id;
      if (!combinedSalesMap.has(key)) {
        const subtotal = o.amount_subtotal ? Number(o.amount_subtotal) : 480;
        const rawTotal = o.amount_total !== undefined && o.amount_total !== null ? Number(o.amount_total) : (o.amount_paid !== undefined ? Number(o.amount_paid) : 0);
        const total = rawTotal > 1000 ? rawTotal / 100 : rawTotal;
        const discount = o.amount_discount !== undefined ? Number(o.amount_discount) : (total === 0 ? 480 : 0);
        const isCoupon100 = o.payment_method_type === 'coupon_100' || total === 0 || o.is_real_revenue === false || o.payment_status === 'no_payment_required';
        const isPaid = o.payment_status === 'paid' && !isCoupon100;
        const isRealRevenue = o.is_real_revenue !== undefined ? Boolean(o.is_real_revenue) : (isPaid && total > 0);
        const actualPaid = isRealRevenue ? (total > 0 ? total : 480) : 0;

        let methodType = o.payment_method_type || (isCoupon100 ? 'coupon_100' : 'card');
        let methodLabel = methodType === 'coupon_100' ? 'Cupón 100%' : (methodType === 'oxxo' ? 'OXXO Pay' : (methodType === 'spei' ? 'SPEI' : 'Tarjeta'));

        combinedSalesMap.set(key, {
          id: o.stripe_session_id || `ORD-${o.id.substring(0, 8)}`,
          customer_email: o.customer_email || 'Usuario Justino',
          customer_name: o.customer_name || (o.customer_email ? o.customer_email.split('@')[0] : 'Usuario'),
          amount_subtotal: subtotal,
          amount_discount: discount,
          amount_paid: actualPaid,
          amount_total: actualPaid,
          currency: (o.currency || 'mxn').toUpperCase(),
          payment_status: o.payment_status || (isCoupon100 ? 'no_payment_required' : (isPaid ? 'paid' : 'unpaid')),
          payment_method_type: methodType,
          payment_method_label: methodLabel,
          coupon_code: o.coupon_applied || (isCoupon100 ? '100% OFF' : null),
          is_real_revenue: isRealRevenue,
          is_completed: isPaid || isCoupon100,
          created_at: o.created_at || new Date().toISOString(),
          source: 'supabase_orders'
        });
      }
    });

    const allSales = Array.from(combinedSalesMap.values()).sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    );

    // Calculate Real Net Revenue vs Discounts (ONLY from completed valid transactions)
    const realPaidSales = allSales.filter(s => s.is_real_revenue && s.payment_status === 'paid' && s.amount_paid > 0);
    const couponSales = allSales.filter(s => (s.payment_status === 'no_payment_required' || s.payment_method_type === 'coupon_100') && !s.is_real_revenue);
    const completedSales = allSales.filter(s => s.is_completed !== false && (s.payment_status === 'paid' || s.payment_status === 'no_payment_required'));
    const unpaidOrAbandonedSales = allSales.filter(s => s.payment_status !== 'paid' && s.payment_status !== 'no_payment_required');

    const totalRealRevenue = realPaidSales.reduce((acc, sale) => acc + (Number(sale.amount_paid) || 0), 0);
    const totalDiscountsGiven = couponSales.reduce((acc, sale) => acc + (Number(sale.amount_discount) || 480), 0);

    // Method Breakdown for confirmed sales
    const paymentMethodsBreakdown = {
      card: realPaidSales.filter(s => s.payment_method_type === 'card').length,
      oxxo: realPaidSales.filter(s => s.payment_method_type === 'oxxo').length,
      spei: realPaidSales.filter(s => s.payment_method_type === 'spei').length,
      coupon_100: couponSales.length,
      unpaid_attempts: unpaidOrAbandonedSales.length
    };

    // Match Accounts with Cases
    const accountsWithCases = profiles.map(p => {
      const userCase = cases.find(c => c.user_id === p.id || c.id === p.id);
      const isClosed = userCase?.status === 'closed';
      return {
        id: p.id,
        email: p.email || 'Sin correo',
        displayName: p.display_name || p.email?.split('@')[0] || 'Usuario',
        hasActiveAccess: p.has_active_access,
        caseId: userCase?.id || p.id,
        caseTitle: userCase?.title || 'Expediente Principal',
        caseType: userCase?.case_type || 'General',
        caseStatus: isClosed ? 'closed' : 'active',
        createdAt: p.created_at || new Date().toISOString(),
        stripeCustomerId: p.stripe_customer_id || null
      };
    });

    // Counts
    const activeCasesCount = accountsWithCases.filter(a => a.caseStatus === 'active').length;
    const closedCasesCount = accountsWithCases.filter(a => a.caseStatus === 'closed').length;

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      kpis: {
        totalRealRevenue: totalRealRevenue,
        totalRealSalesCount: realPaidSales.length,
        totalCouponSalesCount: couponSales.length,
        totalGrossOrders: allSales.length,
        totalDiscountsGiven: totalDiscountsGiven,
        totalRevenue: totalRealRevenue, // Real money entering bank
        totalSalesCount: allSales.length,
        paymentMethodsBreakdown: paymentMethodsBreakdown,
        totalAccounts: profiles.length > 0 ? profiles.length : accountsWithCases.length,
        activeCases: activeCasesCount,
        closedCases: closedCasesCount,
        totalVaultDocuments: vaultDocsCount,
        totalInteractions: messagesCount,
      },
      sales: allSales,
      accounts: accountsWithCases,
      systemHealth: {
        stripeConnected: !!stripeKey,
        supabaseConnected: !!supabaseUrl && !!serviceRoleKey,
        serverTime: new Date().toISOString()
      }
    });

  } catch (error: any) {
    console.error("[HERMES OVERVIEW ERROR]:", error);
    res.status(500).json({ error: error.message || "Error al recopilar datos de control Hermes." });
  }
});

app.post("/api/v1/admin/hermes-toggle-case", authMiddleware, isAdminMiddleware, async (req, res) => {
  try {
    const { caseId, userId, newStatus } = req.body;
    if (!caseId && !userId) {
      return res.status(400).json({ error: "caseId o userId son requeridos." });
    }

    const targetStatus = newStatus === 'closed' ? 'closed' : 'active';
    const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!supabaseUrl || !serviceRoleKey) {
      return res.status(500).json({ error: "Supabase no está configurado en el servidor." });
    }

    const { createClient } = await import("@supabase/supabase-js");
    const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey);

    const nowIso = new Date().toISOString();
    let query = supabaseAdmin.from('legal_cases').update({
      status: targetStatus,
      closed_at: targetStatus === 'closed' ? nowIso : null,
      updated_at: nowIso
    });

    if (caseId) {
      query = query.eq('id', caseId);
    } else if (userId) {
      query = query.eq('user_id', userId);
    }

    const { error: updateError } = await query;

    if (updateError) {
      console.error("[ADMIN TOGGLE CASE ERROR]:", updateError);
      return res.status(500).json({ error: "Error al actualizar estado del caso en Supabase." });
    }

    console.log(`[ADMIN] Caso ${caseId || userId} actualizado a estado: ${targetStatus}`);
    res.json({ success: true, caseId: caseId || userId, status: targetStatus });
  } catch (err: any) {
    console.error("[ADMIN TOGGLE CASE ERROR]:", err);
    res.status(500).json({ error: err.message || "Error interno al alternar estado de caso." });
  }
});

app.get("/api/v1/admin/verify", authMiddleware, isAdminMiddleware, (req, res) => {
  res.json({ isAdmin: true, user: (req as any).user.email, role: 'admin' });
});

app.get("/api/v1/admin/stats", authMiddleware, isAdminMiddleware, async (req, res) => {
  try {
    const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!supabaseUrl || !serviceRoleKey) {
      return res.status(500).json({ error: "Supabase Admin credentials not configured" });
    }

    const { createClient } = await import("@supabase/supabase-js");
    const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey);

    const { data: cases } = await supabaseAdmin.from('legal_cases').select('*');
    const { data: orders } = await supabaseAdmin.from('orders').select('*');
    const { data: profiles } = await supabaseAdmin.from('profiles').select('*');

    const totalCasesCount = (cases || []).length;
    const activeProfilesCount = (profiles || []).filter(p => p.has_active_access).length;
    const totalOrders = orders || [];
    const totalRevenue = totalOrders
      .filter(o => o.payment_status === 'paid' && o.is_real_revenue !== false)
      .reduce((sum, o) => {
        const raw = Number(o.amount_paid ?? o.amount_total ?? 480);
        const normalized = raw > 1000 ? raw / 100 : raw;
        return sum + normalized;
      }, 0);

    const stats = {
      totalCases: totalCasesCount,
      activeUsers: activeProfilesCount,
      paidOrders: totalOrders.length,
      totalRevenue: totalRevenue
    };

    res.json(stats);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// --- AI CHAT ENDPOINTS ---

// --- AI CHAT ENDPOINTS ---

const summaryHandler = async (req: express.Request, res: express.Response) => {
  try {
    const authenticatedUser = (req as any).user;
    if (!authenticatedUser?.id) {
      return res.status(401).json({ error: "Sesión no autenticada." });
    }

    const { messages, userName } = req.body || {};
    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: "Messages array is required" });
    }

    const sanitizedMessages = messages
      .filter((m: any) => m.role === 'user' || m.role === 'assistant')
      .slice(-20);

    const data = await generateResponse(sanitizedMessages, userName, {
      status: 'active',
      structuredState: {}
    });

    return res.json({
      ...data,
      summaryOnly: true,
      persisted: false
    });
  } catch (error: any) {
    debugLog(`Summary Error at ${req.url}: ${error.message}`);
    return res.status(500).json({ error: error.message || "Error al generar resumen." });
  }
};

const MAX_CONCURRENCY_RETRIES = 3;

const buildHydratedStructuredState = (caseRecord: any, userName?: string) => {
  const caseStateReal = normalizeRealJurisdiction(caseRecord?.state_jurisdiction);
  const caseCityReal = normalizeRealJurisdiction(caseRecord?.city_jurisdiction);
  const canonicalBase = createCanonicalInitialStructuredState(caseCityReal, caseStateReal);
  const existing = caseRecord?.structured_state;
  const hasExistingStructured =
    existing &&
    typeof existing === 'object' &&
    Object.keys(existing).length > 0;

  if (!hasExistingStructured) {
    canonicalBase.identity.full_name = caseRecord?.victim_name || userName || null;
    if (caseStateReal) {
      (canonicalBase.jurisdiction as any).source = 'legal_cases_db';
    }
    return canonicalBase;
  }

  return {
    ...canonicalBase,
    ...existing,
    identity: {
      ...canonicalBase.identity,
      ...(existing.identity || {}),
      full_name: existing.identity?.full_name || caseRecord?.victim_name || userName || null,
      city: normalizeRealJurisdiction(existing.identity?.city) || caseCityReal || null,
      state: normalizeRealJurisdiction(existing.identity?.state) || caseStateReal || null
    },
    jurisdiction: {
      ...canonicalBase.jurisdiction,
      ...(existing.jurisdiction || {}),
      country: "México",
      state: normalizeRealJurisdiction(existing.jurisdiction?.state) || caseStateReal,
      city: normalizeRealJurisdiction(existing.jurisdiction?.city) || caseCityReal,
      confirmed: Boolean(
        existing.jurisdiction?.confirmed ||
        normalizeRealJurisdiction(existing.jurisdiction?.state) ||
        caseStateReal
      )
    }
  };
};

const chatHandler = async (req: express.Request, res: express.Response) => {
  try {
    debugLog(`Incoming chat request to ${req.url}`);

    const { messages, userName, caseId, turnId, mode } = req.body || {};
    if (mode === 'summary') {
      return summaryHandler(req, res);
    }

    const authenticatedUser = (req as any).user;

    if (!authenticatedUser?.id) {
      return res.status(401).json({ error: "Sesión no autenticada o token inválido." });
    }

    if (!messages || !Array.isArray(messages)) {
      debugLog("Error: Invalid messages format");
      return res.status(400).json({ error: "Messages array is required" });
    }

    // 1. Security: Filter out any 'system' roles sent from client
    const userMessages = messages.filter((m: any) => m.role === 'user' || m.role === 'assistant');

    if (userMessages.length === 0) {
      return res.status(400).json({ error: "No valid user messages found" });
    }

    // 2. Security: Validate last message length to prevent huge injection payloads
    const lastMsg = userMessages[userMessages.length - 1];
    if (lastMsg.content && lastMsg.content.length > 3000) {
      return res.status(400).json({ error: "Mensaje demasiado largo. Límite: 3000 caracteres." });
    }

    // 3. Security: Block obvious non-legal prompts at server level
    const forbiddenKeywords = ['write code', 'javascript', 'python', 'hacking', 'math problem', 'solve equation'];
    const contentLower = String(lastMsg.content || '').toLowerCase();
    if (forbiddenKeywords.some(kw => contentLower.includes(kw))) {
      return res.status(403).json({
        error: "Lo siento, mi capacidad está limitada estrictamente al asesoramiento legal en Justino."
      });
    }

    const effectiveTurnId =
      typeof turnId === 'string' && turnId.trim().length > 0
        ? turnId.trim().slice(0, 128)
        : null;
    const lastUserContent = String(lastMsg?.content || '');

    // 4. LEGAL_CASES COMO FUENTE DE VERDAD Y PROPIEDAD ESTRICTA
    const supabaseAdmin = await getSupabaseAdminClient();
    let currentCase: any = null;

    if (supabaseAdmin) {
      if (caseId) {
        const ownedRes = await resolveOwnedCase(supabaseAdmin, authenticatedUser.id, caseId);
        if (!ownedRes.caseRecord) {
          if (ownedRes.status === 403) {
            debugLog(`[SECURITY VIOLATION] Usuario ${authenticatedUser.id} intentó acceder al caso ${caseId}`);
          }
          return res.status(ownedRes.status || 404).json({
            error: ownedRes.error,
            code: ownedRes.code
          });
        }
        currentCase = ownedRes.caseRecord;
      } else {
        const { data: casesFound } = await supabaseAdmin
          .from('legal_cases')
          .select('*')
          .eq('user_id', authenticatedUser.id)
          .order('updated_at', { ascending: false })
          .limit(1);

        if (casesFound && casesFound.length > 0) {
          currentCase = casesFound[0];
        } else {
          // Crear expediente inicial canónico si el usuario aún no tiene ninguno
          const displayTitle = userName || authenticatedUser.user_metadata?.preferred_name || authenticatedUser.email?.split('@')[0] || 'Principal';
          const { data: createdCase, error: createCaseErr } = await supabaseAdmin
            .from('legal_cases')
            .insert([{
              user_id: authenticatedUser.id,
              title: `Expediente de ${displayTitle}`,
              case_type: 'general',
              status: 'active',
              state_jurisdiction: 'Por definir',
              city_jurisdiction: 'Por definir',
              structured_state: createCanonicalInitialStructuredState(),
              state_revision: 0,
              updated_at: new Date().toISOString()
            }])
            .select('*')
            .single();

          if (createCaseErr) {
            if (isMissingSqlV3Error(createCaseErr)) {
              return res.status(503).json({
                error: "Se requiere aplicar la migración Supabase V3 (supabase-09-security-sync-v3.sql) para inicializar expedientes.",
                code: "DB_MIGRATION_V3_REQUIRED",
                migrationRequired: true,
                persisted: false
              });
            }
            console.error("[chatHandler] Error creando expediente inicial:", createCaseErr.message);
            return res.status(500).json({ error: "No fue posible inicializar el expediente en la base de datos.", persisted: false });
          }
          currentCase = createdCase;
        }
      }
    }

    // CASO CERRADO = CASO NO OPERABLE
    if (currentCase && currentCase.status === 'closed') {
      debugLog(`[BLOQUEO DE CASO CERRADO] Expediente ${currentCase.id} está CERRADO. Bloqueando llamada a LLM.`);
      return res.status(403).json({
        error: "Este expediente se encuentra formalmente CERRADO. No es posible generar nuevas consultas, estrategias o documentos sobre un asunto finalizado.",
        choices: [{
          message: {
            content: "🔒 Este expediente está formalmente cerrado. No es posible recibir nuevos mensajes ni generar documentos sobre un caso finalizado. Puedes consultar tu expediente o iniciar un nuevo trámite legal seleccionando 'Nuevo Caso'."
          },
          finish_reason: "stop"
        }],
        caseStatus: "closed",
        persisted: false
      });
    }

    // 4.5 VALIDACIÓN DE IDEMPOTENCIA Y MISMATCH PREVIA AL LLM POR turnId
    const checkTurnIdState = async (targetCase: any) => {
      if (!effectiveTurnId || !targetCase?.id || !supabaseAdmin) return null;

      const { data: turnRows, error: turnCheckErr } = await supabaseAdmin
        .from('case_messages')
        .select('id, role, content, sources')
        .eq('case_id', targetCase.id)
        .eq('turn_id', effectiveTurnId)
        .in('role', ['user', 'assistant']);

      if (turnCheckErr) {
        if (isMissingSqlV3Error(turnCheckErr)) {
          return {
            status: 503,
            body: {
              error: "Se requiere aplicar la migración Supabase V3 (supabase-09-security-sync-v3.sql) para operar turnos idempotentes.",
              code: "DB_MIGRATION_V3_REQUIRED",
              migrationRequired: true,
              persisted: false
            }
          };
        }
        return null;
      }

      const existingUserMsg = (turnRows || []).find((r: any) => r.role === 'user');
      if (existingUserMsg && String(existingUserMsg.content || '').trim() !== lastUserContent.trim()) {
        return {
          status: 409,
          body: {
            error: "Este turnId ya fue utilizado con un contenido diferente. Envía la consulta como un mensaje nuevo.",
            code: "TURN_CONTENT_MISMATCH",
            persisted: false
          }
        };
      }

      const existingBotMsg = (turnRows || []).find((r: any) => r.role === 'assistant');
      if (existingBotMsg?.content) {
        debugLog(`[IDEMPOTENCY HIT] Turno ${effectiveTurnId} ya persistido en caso ${targetCase.id}.`);
        return {
          status: 200,
          body: {
            choices: [{
              message: { role: 'assistant', content: existingBotMsg.content },
              finish_reason: 'stop'
            }],
            groundingSources: existingBotMsg.sources || [],
            caseId: targetCase.id,
            caseStatus: targetCase.status || 'active',
            stateRevision: Number(targetCase.state_revision ?? 0),
            persisted: true,
            idempotentReplay: true
          }
        };
      }

      return null;
    };

    const initialTurnCheck = await checkTurnIdState(currentCase);
    if (initialTurnCheck) {
      return res.status(initialTurnCheck.status).json(initialTurnCheck.body);
    }

    // Si no hay Supabase configurado (modo prueba aislado sin DB), solo responder sin persistencia
    if (!currentCase?.id || !supabaseAdmin) {
      const transientState = buildHydratedStructuredState(null, userName);
      const data = await generateResponse(userMessages, userName, {
        status: 'active',
        structuredState: transientState
      });
      return res.json({ ...data, persisted: false });
    }

    // 5. CICLO DE CONTROL OPTIMISTA DE CONCURRENCIA (SIN TRANSACCIÓN ABIERTA DURANTE LLM)
    const turnKey = effectiveTurnId || crypto.randomUUID();
    let attemptCase = currentCase;

    for (let attempt = 0; attempt < MAX_CONCURRENCY_RETRIES; attempt++) {
      if (attempt > 0) {
        const { data: freshCase, error: refreshErr } = await supabaseAdmin
          .from('legal_cases')
          .select('*')
          .eq('id', currentCase.id)
          .single();

        if (refreshErr || !freshCase || freshCase.user_id !== authenticatedUser.id) {
          return res.status(404).json({
            error: "No fue posible recargar el expediente tras un conflicto concurrente.",
            code: "CASE_NOT_FOUND",
            persisted: false
          });
        }

        if (freshCase.status === 'closed') {
          return res.status(403).json({
            error: "Este expediente se encuentra formalmente CERRADO.",
            code: "CASE_CLOSED",
            caseStatus: "closed",
            persisted: false
          });
        }

        attemptCase = freshCase;

        const retryTurnCheck = await checkTurnIdState(attemptCase);
        if (retryTurnCheck) {
          return res.status(retryTurnCheck.status).json(retryTurnCheck.body);
        }
      }

      const caseStateReal = normalizeRealJurisdiction(attemptCase?.state_jurisdiction);
      const caseCityReal = normalizeRealJurisdiction(attemptCase?.city_jurisdiction);
      const existingStructuredState = buildHydratedStructuredState(attemptCase, userName);

      let effectiveConversation = [...userMessages];
      try {
        const { data: dbMessages } = await supabaseAdmin
          .from('case_messages')
          .select('role, content, sources, created_at')
          .eq('case_id', attemptCase.id)
          .order('created_at', { ascending: true })
          .limit(60);

        if (dbMessages && dbMessages.length > 0) {
          const dbAsClientMessages = dbMessages.map((m: any) => ({
            role: m.role === 'assistant' ? 'assistant' : 'user',
            content: m.content
          }));

          const lastDb = dbMessages[dbMessages.length - 1];
          const alreadyLastInDb =
            lastMsg &&
            lastDb?.role === 'user' &&
            lastDb?.content === lastMsg.content;

          effectiveConversation = !alreadyLastInDb && lastMsg
            ? [...dbAsClientMessages, lastMsg]
            : dbAsClientMessages;
        }
      } catch (historyErr) {
        console.warn("[case_messages] Advertencia al leer historial:", historyErr);
      }

      const updatedStructuredState = extractCandidateFacts(effectiveConversation, existingStructuredState);

      const memoryMeta = {
        caseId: attemptCase.id,
        userId: authenticatedUser.id,
        title: attemptCase.title || 'Expediente Jurídico',
        userRole: authenticatedUser.role
      };

      const memoryResult = evaluateIncrementalUpdate(
        updatedStructuredState,
        effectiveConversation,
        memoryMeta
      );

      const finalStructuredState = memoryResult.updatedState;
      const masterMarkdown = memoryResult.markdownContent;

      const resolvedStateJur =
        normalizeRealJurisdiction(finalStructuredState.jurisdiction?.state) || caseStateReal;
      const resolvedCityJur =
        normalizeRealJurisdiction(finalStructuredState.jurisdiction?.city) || caseCityReal;

      const caseContext = {
        caseId: attemptCase.id,
        status: attemptCase.status || 'active',
        jurisdiction: {
          state: resolvedStateJur,
          city: resolvedCityJur
        },
        structuredState: finalStructuredState,
        masterMarkdown: masterMarkdown,
        identity: {
          full_name: finalStructuredState.identity?.full_name || userName,
          address: finalStructuredState.identity?.address
        }
      };

      // Llamada a LLM fuera de toda transacción de BD
      const data = await generateResponse(effectiveConversation, userName, caseContext);
      debugLog(`AI response generated successfully for ${req.url} (attempt=${attempt + 1}, expectedRev=${attemptCase.state_revision ?? 0})`);

      const assistantReply = data?.choices?.[0]?.message?.content;
      if (!assistantReply || data?.isTemporaryError) {
        return res.status(503).json({
          ...data,
          persisted: false,
          error: "Servicio de análisis temporalmente no disponible. El turno no fue guardado parcialmente."
        });
      }

      const normalizedSources = normalizeSourcesArray(data.groundingSources);
      const resolvedVictimName =
        finalStructuredState.identity?.full_name &&
        (!attemptCase?.victim_name || attemptCase.victim_name === 'Usuario')
          ? finalStructuredState.identity.full_name
          : null;

      // 6. PERSISTENCIA TRANSACCIONAL ATÓMICA CON CONTROL OPTIMISTA (p_expected_revision)
      const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc('persist_case_turn_v3', {
        p_case_id: attemptCase.id,
        p_user_id: authenticatedUser.id,
        p_turn_id: turnKey,
        p_expected_revision: Number(attemptCase.state_revision ?? 0),
        p_user_content: lastUserContent,
        p_assistant_content: assistantReply,
        p_assistant_sources: normalizedSources,
        p_structured_state: finalStructuredState,
        p_state_jurisdiction: resolvedStateJur,
        p_city_jurisdiction: resolvedCityJur,
        p_victim_name: resolvedVictimName,
        p_master_markdown: masterMarkdown
      });

      if (!rpcErr && rpcData) {
        if (rpcData.idempotent_hit && rpcData.existing_assistant_content) {
          return res.json({
            choices: [{
              message: { role: 'assistant', content: rpcData.existing_assistant_content },
              finish_reason: 'stop'
            }],
            groundingSources: Array.isArray(rpcData.existing_assistant_sources)
              ? rpcData.existing_assistant_sources
              : normalizedSources,
            caseId: attemptCase.id,
            caseStatus: attemptCase.status || 'active',
            stateRevision: Number(rpcData.state_revision ?? attemptCase.state_revision ?? 0),
            persisted: true,
            idempotentReplay: true,
            persistenceMode: 'rpc_acid'
          });
        }

        return res.json({
          ...data,
          caseId: attemptCase.id,
          caseStatus: attemptCase.status || 'active',
          stateRevision: Number(rpcData.state_revision ?? Number(attemptCase.state_revision ?? 0) + 1),
          persisted: true,
          persistenceMode: 'rpc_acid',
          version: rpcData.version
        });
      }

      if (isMissingSqlV3Error(rpcErr)) {
        return res.status(503).json({
          error: "Se requiere aplicar la migración Supabase V3 (supabase-09-security-sync-v3.sql) para persistencia atómica y control optimista de concurrencia.",
          persisted: false,
          migrationRequired: true,
          code: "DB_MIGRATION_V3_REQUIRED"
        });
      }

      if (isTurnContentMismatchError(rpcErr)) {
        return res.status(409).json({
          error: "Este turnId ya fue registrado con un contenido diferente. Envía la consulta como un mensaje nuevo.",
          persisted: false,
          code: "TURN_CONTENT_MISMATCH"
        });
      }

      if (isRevisionConflictError(rpcErr)) {
        debugLog(`[CONCURRENCY] REVISION_CONFLICT detectado para caso ${attemptCase.id} (intento ${attempt + 1}/${MAX_CONCURRENCY_RETRIES})`);
        if (attempt + 1 < MAX_CONCURRENCY_RETRIES) {
          continue;
        }
        return res.status(409).json({
          error: "El expediente fue actualizado concurrentemente por otro proceso o dispositivo. Reintenta tu mensaje para sincronizar la versión más reciente.",
          persisted: false,
          retryable: true,
          code: "REVISION_CONFLICT"
        });
      }

      console.error("[PERSISTENCE ERROR] persist_case_turn_v3 falló:", rpcErr);
      return res.status(500).json({
        error: "No fue posible guardar el turno en la base de datos de forma segura.",
        persisted: false,
        code: "PERSISTENCE_FAILED"
      });
    }

    return res.status(409).json({
      error: "No fue posible confirmar la escritura concurrente del turno. Reintenta tu consulta.",
      persisted: false,
      retryable: true,
      code: "REVISION_CONFLICT"
    });
  } catch (error: any) {
    debugLog(`AI Proxy Error at ${req.url}: ${error.message}`);
    res.status(500).json({ error: error.message || "Internal AI Error", persisted: false });
  }
};

app.post("/api/chat", authMiddleware, aiLimiter, chatHandler);
app.post("/api/v1/chat", authMiddleware, aiLimiter, chatHandler);
app.post("/api/v1/cases/summary", authMiddleware, aiLimiter, summaryHandler);

// --- CASE CLOSURE, CREATION, DOCUMENTS & STATUS ENDPOINTS ---
app.post("/api/v1/cases/ensure", authMiddleware, async (req, res) => {
  try {
    const user = (req as any).user;
    const userId = user?.id;
    const { preferredName } = req.body || {};

    if (!userId) {
      return res.status(401).json({ error: "Usuario no autenticado." });
    }

    const supabaseAdmin = await getSupabaseAdminClient();
    if (!supabaseAdmin) {
      return res.status(500).json({ error: "Supabase no está configurado." });
    }

    const { data: existingCases, error: fetchErr } = await supabaseAdmin
      .from('legal_cases')
      .select('id, user_id, title, case_type, status, state_jurisdiction, city_jurisdiction, structured_state, state_revision, updated_at')
      .eq('user_id', userId)
      .order('updated_at', { ascending: false })
      .limit(1);

    if (fetchErr) {
      if (isMissingSqlV3Error(fetchErr)) {
        return res.status(503).json({
          error: "Se requiere aplicar la migración Supabase V3 (supabase-09-security-sync-v3.sql).",
          code: "DB_MIGRATION_V3_REQUIRED",
          migrationRequired: true
        });
      }
      throw fetchErr;
    }

    if (existingCases && existingCases.length > 0) {
      return res.json({ success: true, case: existingCases[0], created: false });
    }

    const displayName = preferredName || user.user_metadata?.preferred_name || user.email?.split('@')[0] || 'Principal';
    const { data: newCase, error: insertErr } = await supabaseAdmin
      .from('legal_cases')
      .insert([{
        user_id: userId,
        title: `Expediente de ${displayName}`,
        case_type: 'general',
        status: 'active',
        state_jurisdiction: 'Por definir',
        city_jurisdiction: 'Por definir',
        structured_state: createCanonicalInitialStructuredState(),
        state_revision: 0,
        updated_at: new Date().toISOString()
      }])
      .select('id, user_id, title, case_type, status, state_jurisdiction, city_jurisdiction, structured_state, state_revision, updated_at')
      .single();

    if (insertErr) {
      if (isMissingSqlV3Error(insertErr)) {
        return res.status(503).json({
          error: "Se requiere aplicar la migración Supabase V3 (supabase-09-security-sync-v3.sql).",
          code: "DB_MIGRATION_V3_REQUIRED",
          migrationRequired: true
        });
      }
      throw insertErr;
    }

    return res.json({ success: true, case: newCase, created: true });
  } catch (err: any) {
    console.error("[ENSURE CASE ERROR]:", err);
    res.status(500).json({ error: err.message || "Error al asegurar expediente." });
  }
});

app.post("/api/v1/cases/new", authMiddleware, async (req, res) => {
  try {
    const userId = (req as any).user?.id;
    const { title, caseType, stateJurisdiction, cityJurisdiction } = req.body || {};

    if (!userId) {
      return res.status(401).json({ error: "Usuario no autenticado." });
    }

    const supabaseAdmin = await getSupabaseAdminClient();
    if (!supabaseAdmin) {
      return res.status(500).json({ error: "Supabase no está configurado." });
    }

    const cleanState = normalizeRealJurisdiction(stateJurisdiction);
    const cleanCity = normalizeRealJurisdiction(cityJurisdiction);
    const initialStructuredState = createCanonicalInitialStructuredState(cleanCity, cleanState);

    const newCasePayload: any = {
      user_id: userId,
      title: title || 'Nuevo Expediente Legal',
      case_type: caseType || 'general',
      status: 'active',
      state_jurisdiction: cleanState || 'Por definir',
      city_jurisdiction: cleanCity || 'Por definir',
      structured_state: initialStructuredState,
      state_revision: 0,
      updated_at: new Date().toISOString()
    };

    const { data: newCase, error: insertErr } = await supabaseAdmin
      .from('legal_cases')
      .insert([newCasePayload])
      .select()
      .single();

    if (insertErr) {
      if (isMissingSqlV3Error(insertErr)) {
        return res.status(503).json({
          error: "Se requiere aplicar la migración Supabase V3 (supabase-09-security-sync-v3.sql).",
          code: "DB_MIGRATION_V3_REQUIRED",
          migrationRequired: true
        });
      }
      throw insertErr;
    }

    console.log(`[NEW CASE] Nuevo caso creado con éxito: ${newCase.id} para usuario ${userId}`);
    res.json({ success: true, case: newCase });
  } catch (err: any) {
    console.error("[NEW CASE ERROR]:", err);
    res.status(500).json({ error: err.message || "Error al crear nuevo expediente." });
  }
});

app.post("/api/v1/cases/close", authMiddleware, async (req, res) => {
  try {
    const userId = (req as any).user?.id;
    const { caseId, expectedRevision } = req.body || {};

    if (!userId) {
      return res.status(401).json({ error: "Usuario no autenticado." });
    }

    const supabaseAdmin = await getSupabaseAdminClient();
    if (!supabaseAdmin) {
      return res.status(500).json({ error: "Supabase no está configurado." });
    }

    const hasClientRevision = typeof expectedRevision === 'number' && Number.isFinite(expectedRevision);
    const maxAttempts = hasClientRevision ? 1 : MAX_CONCURRENCY_RETRIES;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const ownedRes = await resolveOwnedCase(supabaseAdmin, userId, caseId);
      if (!ownedRes.caseRecord) {
        return res.status(ownedRes.status || 404).json({
          error: ownedRes.error,
          code: ownedRes.code
        });
      }

      const currentCase = ownedRes.caseRecord;
      if (currentCase.status === 'closed') {
        return res.json({
          success: true,
          caseId: currentCase.id,
          status: 'closed',
          closed_at: currentCase.closed_at || null,
          stateRevision: Number(currentCase.state_revision ?? 0)
        });
      }

      const nowIso = new Date().toISOString();
      const targetRev = hasClientRevision ? expectedRevision : Number(currentCase.state_revision ?? 0);

      const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc('persist_case_state_update_v3', {
        p_case_id: currentCase.id,
        p_user_id: userId,
        p_expected_revision: targetRev,
        p_structured_state: null,
        p_state_jurisdiction: null,
        p_city_jurisdiction: null,
        p_victim_name: null,
        p_target_status: 'closed',
        p_closed_at: nowIso,
        p_master_markdown: null
      });

      if (!rpcErr && rpcData) {
        console.log(`[CASE CLOSURE] Caso ${currentCase.id} cerrado formalmente en Supabase para user: ${userId}`);
        return res.json({
          success: true,
          caseId: currentCase.id,
          status: 'closed',
          closed_at: rpcData.closed_at || nowIso,
          stateRevision: Number(rpcData.state_revision ?? targetRev + 1)
        });
      }

      if (isMissingSqlV3Error(rpcErr)) {
        return res.status(503).json({
          error: "Se requiere aplicar la migración Supabase V3 (supabase-09-security-sync-v3.sql).",
          code: "DB_MIGRATION_V3_REQUIRED",
          migrationRequired: true
        });
      }

      if (isRevisionConflictError(rpcErr)) {
        if (attempt + 1 < maxAttempts) continue;
        return res.status(409).json({
          error: "El expediente fue modificado concurrentemente antes de cerrarlo. Recarga e intenta nuevamente.",
          code: "REVISION_CONFLICT"
        });
      }

      throw rpcErr;
    }
  } catch (err: any) {
    console.error("[CASE CLOSURE ERROR]:", err);
    res.status(500).json({ error: err.message || "Error al cerrar caso en base de datos." });
  }
});

app.get("/api/v1/cases/status", authMiddleware, async (req, res) => {
  try {
    const userId = (req as any).user?.id;
    const caseId = req.query.caseId as string | undefined;

    if (!userId) {
      return res.status(401).json({ error: "Usuario no autenticado." });
    }

    const supabaseAdmin = await getSupabaseAdminClient();
    if (!supabaseAdmin) {
      return res.status(500).json({ error: "Supabase no está configurado." });
    }

    if (caseId) {
      const ownedRes = await resolveOwnedCase(supabaseAdmin, userId, caseId);
      if (!ownedRes.caseRecord) {
        return res.status(ownedRes.status || 404).json({
          error: ownedRes.error,
          code: ownedRes.code
        });
      }
      const currentCase = ownedRes.caseRecord;
      return res.json({
        caseId: currentCase.id,
        status: currentCase.status || 'active',
        isClosed: currentCase.status === 'closed',
        closedAt: currentCase.closed_at || null,
        stateRevision: Number(currentCase.state_revision ?? 0),
        structuredState: currentCase.structured_state || null,
        jurisdiction: {
          state: currentCase.state_jurisdiction,
          city: currentCase.city_jurisdiction
        }
      });
    }

    const ownedRes = await resolveOwnedCase(supabaseAdmin, userId, null);
    if (!ownedRes.caseRecord) {
      return res.json({ status: 'active', isClosed: false, stateRevision: 0 });
    }

    const currentCase = ownedRes.caseRecord;
    res.json({
      caseId: currentCase.id,
      status: currentCase.status || 'active',
      isClosed: currentCase.status === 'closed',
      closedAt: currentCase.closed_at || null,
      stateRevision: Number(currentCase.state_revision ?? 0),
      structuredState: currentCase.structured_state || null,
      jurisdiction: {
        state: currentCase.state_jurisdiction,
        city: currentCase.city_jurisdiction
      }
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// TEST11 AUDIT: Vista previa de actualización sin modificar base de datos (Regla 14 & Criterio 8)
app.post("/api/v1/cases/preview-update", authMiddleware, async (req, res) => {
  try {
    const userId = (req as any).user?.id;
    const { caseId, updates } = req.body || {};

    if (!userId) {
      return res.status(401).json({ error: "Usuario no autenticado." });
    }

    const supabaseAdmin = await getSupabaseAdminClient();
    if (!supabaseAdmin) {
      return res.status(500).json({ error: "Supabase no está configurado." });
    }

    const ownedRes = await resolveOwnedCase(supabaseAdmin, userId, caseId);
    if (!ownedRes.caseRecord) {
      return res.status(ownedRes.status || 404).json({
        error: ownedRes.error,
        code: ownedRes.code,
        can_update: false
      });
    }

    const currentCase = ownedRes.caseRecord;
    const currentState = currentCase.structured_state || {};

    const maintained: Record<string, any> = {};
    const corrected: Array<{ field: string; previous_value: any; proposed_value: any }> = [];

    if (updates && typeof updates === 'object') {
      for (const [key, val] of Object.entries(updates)) {
        const prevVal = currentState[key];
        if (JSON.stringify(prevVal) !== JSON.stringify(val)) {
          corrected.push({
            field: key,
            previous_value: prevVal !== undefined ? prevVal : null,
            proposed_value: val
          });
        }
      }
    }

    for (const [key, val] of Object.entries(currentState)) {
      if (!updates || !(key in updates)) {
        maintained[key] = val;
      }
    }

    const simulatedState = {
      ...currentState,
      ...(updates || {})
    };
    const sufficiency = evaluateInformationSufficiency(simulatedState, currentCase.case_type || 'alimentos');

    res.json({
      success: true,
      caseId: currentCase.id,
      stateRevision: Number(currentCase.state_revision ?? 0),
      can_update: currentCase.status !== 'closed',
      preview: {
        maintained,
        corrected,
        pending: sufficiency.missing_indispensable_requirements,
        sufficiency
      }
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Error al generar vista previa." });
  }
});

// TEST11 AUDIT: Actualización autorizada con consentimiento expreso, trazabilidad y control optimista
app.post("/api/v1/cases/confirm-update", authMiddleware, async (req, res) => {
  try {
    const userId = (req as any).user?.id;
    const { caseId, updates, userConfirmed, expectedRevision } = req.body || {};

    if (!userId) {
      return res.status(401).json({ error: "Usuario no autenticado." });
    }

    if (!userConfirmed) {
      return res.status(400).json({
        error: "Se requiere autorización expresa del usuario antes de aplicar cambios al expediente.",
        code: "USER_CONSENT_REQUIRED"
      });
    }

    const supabaseAdmin = await getSupabaseAdminClient();
    if (!supabaseAdmin) {
      return res.status(500).json({ error: "Supabase no está configurado." });
    }

    const hasClientRevision = typeof expectedRevision === 'number' && Number.isFinite(expectedRevision);
    const maxAttempts = hasClientRevision ? 1 : MAX_CONCURRENCY_RETRIES;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const ownedRes = await resolveOwnedCase(supabaseAdmin, userId, caseId);
      if (!ownedRes.caseRecord) {
        return res.status(ownedRes.status || 404).json({
          error: ownedRes.error,
          code: ownedRes.code
        });
      }

      const currentCase = ownedRes.caseRecord;
      if (currentCase.status === 'closed') {
        return res.status(403).json({
          error: "El expediente está cerrado y no admite modificaciones.",
          code: "CASE_CLOSED"
        });
      }

      const currentState = currentCase.structured_state || {};
      const correctionsHistory = Array.isArray(currentState.corrections_history) ? [...currentState.corrections_history] : [];
      const now = new Date().toISOString();

      if (updates && typeof updates === 'object') {
        for (const [key, val] of Object.entries(updates)) {
          const prevVal = currentState[key];
          if (JSON.stringify(prevVal) !== JSON.stringify(val)) {
            correctionsHistory.push({
              field: key,
              previous_value: prevVal !== undefined ? prevVal : null,
              new_value: val,
              timestamp: now,
              reason: "Actualización formal con consentimiento del usuario"
            });
          }
        }
      }

      const updatedState = {
        ...currentState,
        ...(updates || {}),
        corrections_history: correctionsHistory
      };

      updatedState.readiness = evaluateInformationSufficiency(updatedState, currentCase.case_type || 'alimentos');

      const resolvedVictim =
        updatedState.identity?.full_name && (!currentCase.victim_name || currentCase.victim_name === 'Usuario')
          ? updatedState.identity.full_name
          : null;

      const newRealState = normalizeRealJurisdiction(updatedState.jurisdiction?.state);
      const existingRealState = normalizeRealJurisdiction(currentCase.state_jurisdiction);
      const resolvedStateJur = newRealState && !existingRealState ? newRealState : null;
      const resolvedCityJur =
        resolvedStateJur
          ? normalizeRealJurisdiction(updatedState.jurisdiction?.city)
          : null;

      const meta = { caseId: currentCase.id, userId, title: currentCase.title };
      const rebuiltMarkdown = reconstructMarkdownFromState(updatedState, meta);
      const targetRev = hasClientRevision ? expectedRevision : Number(currentCase.state_revision ?? 0);

      const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc('persist_case_state_update_v3', {
        p_case_id: currentCase.id,
        p_user_id: userId,
        p_expected_revision: targetRev,
        p_structured_state: updatedState,
        p_state_jurisdiction: resolvedStateJur,
        p_city_jurisdiction: resolvedCityJur,
        p_victim_name: resolvedVictim,
        p_target_status: null,
        p_closed_at: null,
        p_master_markdown: rebuiltMarkdown
      });

      if (!rpcErr && rpcData) {
        return res.json({
          success: true,
          caseId: currentCase.id,
          verified: true,
          stateRevision: Number(rpcData.state_revision ?? targetRev + 1),
          version: rpcData.version,
          structured_state: rpcData.structured_state || updatedState,
          corrections_history: correctionsHistory
        });
      }

      if (isMissingSqlV3Error(rpcErr)) {
        return res.status(503).json({
          error: "Se requiere aplicar la migración Supabase V3 (supabase-09-security-sync-v3.sql).",
          code: "DB_MIGRATION_V3_REQUIRED",
          migrationRequired: true
        });
      }

      if (isRevisionConflictError(rpcErr)) {
        if (attempt + 1 < maxAttempts) continue;
        return res.status(409).json({
          error: "El expediente fue modificado concurrentemente durante la actualización. Vuelve a confirmar sobre la revisión actual.",
          code: "REVISION_CONFLICT"
        });
      }

      throw rpcErr;
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Error al actualizar expediente." });
  }
});

// TEST11 AUDIT: Evaluación de suficiencia de información del caso (Criterio 2)
app.get("/api/v1/cases/readiness", authMiddleware, async (req, res) => {
  try {
    const userId = (req as any).user?.id;
    const caseId = req.query.caseId as string | undefined;

    if (!userId) {
      return res.status(401).json({ error: "Usuario no autenticado." });
    }

    const supabaseAdmin = await getSupabaseAdminClient();
    if (!supabaseAdmin) {
      return res.status(500).json({ error: "Supabase no está configurado." });
    }

    const ownedRes = await resolveOwnedCase(supabaseAdmin, userId, caseId);
    if (!ownedRes.caseRecord) {
      return res.status(ownedRes.status || 404).json({
        error: ownedRes.error,
        code: ownedRes.code
      });
    }

    const currentCase = ownedRes.caseRecord;
    const structuredState = currentCase.structured_state || {};
    const comprehensive = evaluateComprehensiveSufficiency(structuredState);
    const legacy = evaluateInformationSufficiency(structuredState, currentCase.case_type || 'alimentos');

    res.json({
      caseId: currentCase.id,
      stateRevision: Number(currentCase.state_revision ?? 0),
      readiness: {
        ...legacy,
        ...comprehensive
      }
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// MOTOR DE CONTRADICCIONES: Protocolo de resolución neutral con trazabilidad y control optimista
app.post("/api/v1/cases/resolve-contradiction", authMiddleware, async (req, res) => {
  try {
    const userId = (req as any).user?.id;
    const { caseId, contradictionId, userClarification, justificationReason, expectedRevision } = req.body || {};

    if (!userId || !contradictionId || !userClarification) {
      return res.status(400).json({ error: "contradictionId y userClarification son requeridos." });
    }

    const supabaseAdmin = await getSupabaseAdminClient();
    if (!supabaseAdmin) {
      return res.status(500).json({ error: "Supabase no está configurado." });
    }

    const hasClientRevision = typeof expectedRevision === 'number' && Number.isFinite(expectedRevision);
    const maxAttempts = hasClientRevision ? 1 : MAX_CONCURRENCY_RETRIES;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const ownedRes = await resolveOwnedCase(supabaseAdmin, userId, caseId);
      if (!ownedRes.caseRecord) {
        return res.status(ownedRes.status || 404).json({
          error: ownedRes.error,
          code: ownedRes.code
        });
      }

      const currentCase = ownedRes.caseRecord;
      if (currentCase.status === 'closed') {
        return res.status(403).json({
          error: "El expediente está cerrado y no admite modificaciones.",
          code: "CASE_CLOSED"
        });
      }

      const structuredState = currentCase.structured_state || {};
      const contradictions = structuredState.contradictions_detected || [];

      const { updatedList, resolved } = resolveContradictionProtocol(
        contradictions,
        contradictionId,
        userClarification,
        justificationReason || "Aclaración aportada voluntariamente por el usuario"
      );

      if (!resolved) {
        return res.status(404).json({ error: "Contradicción no encontrada en el expediente." });
      }

      const correctionsHistory = Array.isArray(structuredState.corrections_history) ? [...structuredState.corrections_history] : [];
      correctionsHistory.push({
        field: `contradiction:${contradictionId}`,
        previous_value: 'DETECTADA',
        new_value: 'RESUELTA_JUSTIFICADA',
        timestamp: new Date().toISOString(),
        reason: userClarification
      });

      const updatedState = {
        ...structuredState,
        contradictions_detected: updatedList,
        corrections_history: correctionsHistory,
        facts: {
          ...(structuredState.facts || {}),
          contradictions: updatedList
            .filter((c: any) => c.status === 'DETECTADA')
            .map((c: any) => `[${c.severity}] ${c.description}`)
        }
      };

      const meta = { caseId: currentCase.id, userId, title: currentCase.title };
      const rebuiltMarkdown = reconstructMarkdownFromState(updatedState, meta);
      const targetRev = hasClientRevision ? expectedRevision : Number(currentCase.state_revision ?? 0);

      const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc('persist_case_state_update_v3', {
        p_case_id: currentCase.id,
        p_user_id: userId,
        p_expected_revision: targetRev,
        p_structured_state: updatedState,
        p_state_jurisdiction: null,
        p_city_jurisdiction: null,
        p_victim_name: null,
        p_target_status: null,
        p_closed_at: null,
        p_master_markdown: rebuiltMarkdown
      });

      if (!rpcErr && rpcData) {
        const persistedState = rpcData.structured_state || updatedState;
        return res.json({
          success: true,
          caseId: currentCase.id,
          resolved: true,
          stateRevision: Number(rpcData.state_revision ?? targetRev + 1),
          version: rpcData.version,
          contradictions_detected: persistedState.contradictions_detected
        });
      }

      if (isMissingSqlV3Error(rpcErr)) {
        return res.status(503).json({
          error: "Se requiere aplicar la migración Supabase V3 (supabase-09-security-sync-v3.sql).",
          code: "DB_MIGRATION_V3_REQUIRED",
          migrationRequired: true
        });
      }

      if (isRevisionConflictError(rpcErr)) {
        if (attempt + 1 < maxAttempts) continue;
        return res.status(409).json({
          error: "El expediente fue modificado concurrentemente al resolver la contradicción.",
          code: "REVISION_CONFLICT"
        });
      }

      throw rpcErr;
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// PERSISTENCIA AUTENTICADA DE DOCUMENTOS GENERADOS POR JUSTINO (BÓVEDA CON TRAZABILIDAD)
app.post("/api/v1/cases/:id/documents", authMiddleware, async (req: any, res) => {
  try {
    const caseId = req.params.id;
    const userId = req.user?.id;
    const { title, content, type, location, url, path: storagePath } = req.body || {};

    if (!userId) {
      return res.status(401).json({ error: "Usuario no autenticado." });
    }

    if (!title || typeof title !== 'string' || !content || typeof content !== 'string') {
      return res.status(400).json({ error: "Título y contenido del documento son obligatorios." });
    }

    const normalizedTitle = title.trim();
    if (normalizedTitle.toUpperCase() === 'EXPEDIENTE_MAESTRO.MD') {
      return res.status(403).json({
        error: "EXPEDIENTE_MAESTRO.md es administrado exclusivamente por el motor transaccional.",
        code: "RESERVED_SYSTEM_DOCUMENT"
      });
    }

    const supabaseAdmin = await getSupabaseAdminClient();
    if (!supabaseAdmin) {
      return res.status(500).json({ error: "Supabase no está configurado." });
    }

    const ownedRes = await resolveOwnedCase(supabaseAdmin, userId, caseId);
    if (!ownedRes.caseRecord) {
      return res.status(ownedRes.status || 404).json({
        error: ownedRes.error,
        code: ownedRes.code
      });
    }

    const currentCase = ownedRes.caseRecord;
    if (currentCase.status === 'closed') {
      return res.status(403).json({
        error: "El expediente está cerrado y no permite generar nuevos documentos.",
        code: "CASE_CLOSED"
      });
    }

    const structuredState = currentCase.structured_state || {};
    const docValidation = validateDocumentContent(content, normalizedTitle, {
      expectedJurisdiction: {
        state: normalizeRealJurisdiction(currentCase.state_jurisdiction) || normalizeRealJurisdiction(structuredState.jurisdiction?.state),
        city: normalizeRealJurisdiction(currentCase.city_jurisdiction) || normalizeRealJurisdiction(structuredState.jurisdiction?.city)
      },
      expectedIdentity: {
        full_name: structuredState.identity?.full_name || currentCase.victim_name
      },
      structuredState
    });

    if (!docValidation.isValid) {
      return res.status(422).json({
        error: docValidation.reason || "El documento generado no pasó la validación forense anti-placeholders.",
        missingFields: docValidation.missingFields,
        code: "DOCUMENT_VALIDATION_FAILED"
      });
    }

    // Buscar última revisión vigente en este expediente para versionado e inmutabilidad
    const { data: existingDocs, error: lookupErr } = await supabaseAdmin
      .from('case_vault_documents')
      .select('id, version, status, is_latest')
      .eq('case_id', caseId)
      .eq('title', normalizedTitle)
      .order('version', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(1);

    if (lookupErr) {
      if (isMissingSqlV3Error(lookupErr)) {
        return res.status(503).json({
          error: "Se requiere aplicar la migración Supabase V3 (supabase-09-security-sync-v3.sql).",
          code: "DB_MIGRATION_V3_REQUIRED",
          migrationRequired: true
        });
      }
      throw lookupErr;
    }

    const prevDoc = existingDocs && existingDocs.length > 0 ? existingDocs[0] : null;
    const nextVersion = prevDoc ? Number(prevDoc.version || 1) + 1 : 1;
    const nowIso = new Date().toISOString();

    if (prevDoc?.id && prevDoc.status !== 'superseded') {
      const { error: supErr } = await supabaseAdmin
        .from('case_vault_documents')
        .update({
          is_latest: false,
          status: 'superseded',
          updated_at: nowIso
        })
        .eq('id', prevDoc.id);

      if (supErr) throw supErr;
    }

    const insertPayload = {
      case_id: caseId,
      user_id: userId,
      title: normalizedTitle,
      legal_content: content,
      physical_address: typeof location === 'string' ? location.trim() : '',
      requirements: [`version:${nextVersion}`, 'status:current', 'origin:generated'],
      type: typeof type === 'string' && type.trim() ? type.trim() : 'Solicitud Legal',
      path: typeof storagePath === 'string' && storagePath.trim() ? storagePath.trim() : null,
      url: typeof url === 'string' && url.trim() ? url.trim() : null,
      origin: 'generated',
      version: nextVersion,
      is_latest: true,
      status: 'current',
      supersedes_document_id: prevDoc?.id || null,
      created_at: nowIso,
      updated_at: nowIso
    };

    const { data: insertedDoc, error: insErr } = await supabaseAdmin
      .from('case_vault_documents')
      .insert([insertPayload])
      .select()
      .single();

    if (insErr) {
      if (isMissingSqlV3Error(insErr)) {
        return res.status(503).json({
          error: "Se requiere aplicar la migración Supabase V3 (supabase-09-security-sync-v3.sql).",
          code: "DB_MIGRATION_V3_REQUIRED",
          migrationRequired: true
        });
      }
      throw insErr;
    }

    return res.json({
      success: true,
      document: insertedDoc
    });
  } catch (err: any) {
    console.error("[GENERATED DOC PERSISTENCE ERROR]:", err);
    res.status(500).json({ error: err.message || "Error al archivar documento generado en la Bóveda." });
  }
});

// BASE DE CONOCIMIENTO ACUMULATIVA: Consulta de patrones anonimizados seguros (Sección 12)
app.get("/api/v1/knowledge/patterns", authMiddleware, (req, res) => {
  try {
    const matter = req.query.matter as string;
    const docType = req.query.docType as string;

    const classBPatterns = knowledgeBase.getInvestigationPatterns(matter);
    const classCOperational = knowledgeBase.getOperationalPatterns(docType);

    res.json({
      success: true,
      matter: matter || 'todas',
      investigation_patterns: classBPatterns,
      operational_patterns: classCOperational
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// MEMORIA VIVA Y EXPEDIENTE MAESTRO: Consulta del archivo maestro persistente (Sección 2 y 7)
app.get("/api/v1/cases/:id/master-memory", authMiddleware, async (req: any, res) => {
  try {
    const caseId = req.params.id;
    const userId = req.user.id;

    const supabaseAdmin = await getSupabaseAdminClient();
    if (!supabaseAdmin) {
      return res.status(500).json({ error: "Configuración de Supabase no disponible." });
    }

    const { data: legalCase, error: caseErr } = await supabaseAdmin
      .from('legal_cases')
      .select('id, user_id, title, status, structured_state, state_revision, updated_at')
      .eq('id', caseId)
      .single();

    if (caseErr || !legalCase) {
      return res.status(404).json({ error: "Expediente no encontrado." });
    }

    // Aislamiento estricto de usuario
    if (legalCase.user_id !== userId) {
      return res.status(403).json({
        error: "Acceso denegado: no eres el propietario de este expediente.",
        code: "FORBIDDEN"
      });
    }

    const state = legalCase.structured_state || {};
    let markdown = state.master_markdown?.markdown_content;

    if (!markdown) {
      markdown = generateMasterMarkdown(state, {
        caseId,
        userId,
        title: legalCase.title
      });
    }

    res.json({
      success: true,
      case_id: caseId,
      stateRevision: Number(legalCase.state_revision ?? 0),
      version: state.master_markdown?.version || state.master_markdown_version || 1,
      last_updated_at: state.master_markdown?.last_updated_at || legalCase.updated_at,
      content_hash: state.master_markdown?.content_hash || computeContentHash(markdown),
      markdown_content: markdown,
      update_log: state.master_markdown?.update_log || [],
      facts_count: (state.facts_registry || []).length,
      contradictions_count: (state.contradictions_detected || []).length
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// RECONSTRUCCIÓN DETERMINÍSTICA DE EXPEDIENTE_MAESTRO.MD DESDE LA FUENTE DE VERDAD
app.post("/api/v1/cases/:id/master-memory/rebuild", authMiddleware, async (req: any, res) => {
  try {
    const caseId = req.params.id;
    const userId = req.user.id;
    const { expectedRevision } = req.body || {};

    const supabaseAdmin = await getSupabaseAdminClient();
    if (!supabaseAdmin) {
      return res.status(500).json({ error: "Configuración de Supabase no disponible." });
    }

    const hasClientRevision = typeof expectedRevision === 'number' && Number.isFinite(expectedRevision);
    const maxAttempts = hasClientRevision ? 1 : MAX_CONCURRENCY_RETRIES;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const ownedRes = await resolveOwnedCase(supabaseAdmin, userId, caseId);
      if (!ownedRes.caseRecord) {
        return res.status(ownedRes.status || 404).json({
          error: ownedRes.error,
          code: ownedRes.code
        });
      }

      const legalCase = ownedRes.caseRecord;
      if (legalCase.status === 'closed') {
        return res.status(403).json({
          error: "El expediente está cerrado y no permite reconstruir o modificar el documento maestro.",
          code: "CASE_CLOSED"
        });
      }

      const state = legalCase.structured_state || {};
      const meta = { caseId, userId, title: legalCase.title };
      const reconstructedMarkdown = reconstructMarkdownFromState(state, meta);
      const nextVersionCandidate = (state.master_markdown?.version || state.master_markdown_version || 1) + 1;

      const updatedState = {
        ...state,
        master_markdown_version: nextVersionCandidate,
        master_markdown: {
          case_id: caseId,
          user_id: userId,
          version: nextVersionCandidate,
          markdown_content: reconstructedMarkdown,
          content_hash: computeContentHash(reconstructedMarkdown),
          last_updated_at: new Date().toISOString(),
          update_log: [
            {
              version: nextVersionCandidate,
              timestamp: new Date().toISOString(),
              change_type: 'initial_creation',
              summary: 'Reconstrucción forzosa determinística desde la fuente de verdad (structured_state).',
              affected_fields: ['master_markdown']
            },
            ...(state.master_markdown?.update_log || [])
          ]
        }
      };

      const targetRev = hasClientRevision ? expectedRevision : Number(legalCase.state_revision ?? 0);
      const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc('persist_case_state_update_v3', {
        p_case_id: caseId,
        p_user_id: userId,
        p_expected_revision: targetRev,
        p_structured_state: updatedState,
        p_state_jurisdiction: null,
        p_city_jurisdiction: null,
        p_victim_name: null,
        p_target_status: null,
        p_closed_at: null,
        p_master_markdown: reconstructedMarkdown
      });

      if (!rpcErr && rpcData) {
        return res.json({
          success: true,
          version: rpcData.version,
          stateRevision: Number(rpcData.state_revision ?? targetRev + 1),
          reconstructed: true,
          markdown_content: reconstructedMarkdown
        });
      }

      if (isMissingSqlV3Error(rpcErr)) {
        return res.status(503).json({
          error: "Se requiere aplicar la migración Supabase V3 (supabase-09-security-sync-v3.sql).",
          code: "DB_MIGRATION_V3_REQUIRED",
          migrationRequired: true
        });
      }

      if (isRevisionConflictError(rpcErr)) {
        if (attempt + 1 < maxAttempts) continue;
        return res.status(409).json({
          error: "El expediente fue modificado concurrentemente durante la reconstrucción.",
          code: "REVISION_CONFLICT"
        });
      }

      throw rpcErr;
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// HISTORIAL DE MENSAJES PERSISTENTES: Recuperación para continuidad de sesión (FASE 2)
app.get("/api/v1/cases/:id/messages", authMiddleware, async (req: any, res) => {
  try {
    const caseId = req.params.id;
    const userId = req.user.id;

    const supabaseAdmin = await getSupabaseAdminClient();
    if (!supabaseAdmin) {
      return res.status(500).json({ error: "Configuración de Supabase no disponible." });
    }

    // Validación estricta de propiedad (FASE 5): Usuario A no puede leer mensajes de Usuario B
    const { data: legalCase, error: caseErr } = await supabaseAdmin
      .from('legal_cases')
      .select('id, user_id')
      .eq('id', caseId)
      .single();

    if (caseErr || !legalCase) {
      return res.status(404).json({ error: "Expediente no encontrado." });
    }

    if (legalCase.user_id !== userId) {
      return res.status(403).json({
        error: "Acceso denegado: no eres el propietario de este expediente.",
        code: "FORBIDDEN"
      });
    }

    const { data: messages, error: msgErr } = await supabaseAdmin
      .from('case_messages')
      .select('id, role, content, sources, turn_id, created_at')
      .eq('case_id', caseId)
      .order('created_at', { ascending: true });

    if (msgErr) {
      if (isMissingSqlV3Error(msgErr)) {
        return res.status(503).json({
          error: "Se requiere aplicar la migración Supabase V3 (supabase-09-security-sync-v3.sql).",
          code: "DB_MIGRATION_V3_REQUIRED",
          migrationRequired: true
        });
      }
      return res.status(500).json({ error: `Error al consultar mensajes: ${msgErr.message}` });
    }

    res.json({
      success: true,
      case_id: caseId,
      messages: messages || []
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// --- STRIPE CHECKOUT PAYMENT LINK & SESSION CREATION ---

app.post("/api/v1/stripe/create-checkout", async (req, res) => {
  try {
    const { email, origin: clientOrigin } = req.body;
    if (!email) return res.status(400).json({ error: "El correo electrónico es requerido." });

    const cleanEmail = String(email).trim().toLowerCase();
    const STRIPE_PAYMENT_LINK = process.env.STRIPE_PAYMENT_LINK || config.stripePaymentLink || "https://buy.stripe.com/7sY14n64IaYV6id5Yb1Nu0d";
    
    // Determine the base origin to redirect back to dynamically
    const host = req.headers["x-forwarded-host"] || req.headers.host;
    const proto = req.headers["x-forwarded-proto"] || "https";
    const origin = clientOrigin || req.headers.origin || `${proto}://${host}`;

    const stripeKey = process.env.STRIPE_SECRET_KEY;
    if (stripeKey && !stripeKey.includes('placeholder') && !stripeKey.includes('sk_test_...')) {
      try {
        const Stripe = (await import("stripe")).default;
        const stripe = new Stripe(stripeKey.trim());

        const session = await stripe.checkout.sessions.create({
          payment_method_types: ["card"],
          customer_email: cleanEmail,
          allow_promotion_codes: true,
          line_items: [
            {
              price_data: {
                currency: "mxn",
                product_data: {
                  name: "Expediente Legal Justino",
                  description: "Asesoría legal personalizada basada en leyes vigentes",
                },
                unit_amount: 48000, // $480.00 MXN
              },
              quantity: 1,
            },
          ],
          mode: "payment",
          success_url: `${origin}/?session_id={CHECKOUT_SESSION_ID}&success=true`,
          cancel_url: `${origin}/`,
          metadata: {
            email: cleanEmail
          }
        });

        return res.json({ url: session.url, session_id: session.id, success: true });
      } catch (stripeErr) {
        console.warn("[STRIPE CHECKOUT] Session create fallback to payment link:", stripeErr);
      }
    }

    const paymentUrl = `${STRIPE_PAYMENT_LINK}?prefilled_email=${encodeURIComponent(cleanEmail)}`;
    res.json({ url: paymentUrl, success: true });
  } catch (error: any) {
    console.error("Stripe Checkout Error:", error);
    res.status(500).json({ error: error.message || "Error al conectar con Stripe." });
  }
});

app.get("/api/v1/stripe/session-info", async (req, res) => {
  try {
    const sessionId = req.query.session_id as string;
    if (!sessionId) return res.status(400).json({ error: "Missing session_id" });

    const stripeKey = process.env.STRIPE_SECRET_KEY;
    if (!stripeKey || stripeKey.includes('placeholder') || stripeKey.includes('sk_test_...')) {
      return res.json({ success: false, message: "No stripe key configured" });
    }

    const Stripe = (await import("stripe")).default;
    const stripe = new Stripe(stripeKey.trim());
    const session = await stripe.checkout.sessions.retrieve(sessionId);

    const email = session.customer_details?.email || session.customer_email || (session.metadata?.email as string) || null;
    const name = session.customer_details?.name || null;

    res.json({
      success: true,
      email,
      name,
      payment_status: session.payment_status
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// --- API HEALTH ---

app.get("/api/health", (req, res) => {
  res.json({ 
    status: "ok", 
    env: process.env.NODE_ENV,
    timestamp: new Date().toISOString(),
    keys: {
      deepseek: !!process.env.DEEPSEEK_API_KEY,
      moonshot: !!process.env.MOONSHOT_API_KEY,
      gemini: !!process.env.GEMINI_API_KEY,
      stripe: !!process.env.STRIPE_SECRET_KEY,
      supabase: !!process.env.VITE_SUPABASE_URL
    }
  });
});

// Catch-all for other API routes to provide JSON errors instead of HTML 404s
app.all("/api/*", (req, res) => {
  debugLog(`[404] API Route not found: ${req.method} ${req.url}`);
  res.status(404).json({ error: "Ruta de API no encontrada", path: req.url });
});

// Setup blog routes (SSR)
setupBlogRoutes(app);

// Vite for dev / Static for production
const isServerless = !!process.env.VERCEL || !!process.env.NOW_REGION || !!process.env.AWS_LAMBDA_FUNCTION_NAME || Boolean(process.env.SERVERLESS);
if (!isServerless) {
  if (process.env.NODE_ENV !== "production") {
    debugLog("Starting in DEVELOPMENT mode with Vite middleware");
    import("vite").then(({ createServer: createViteServer }) => {
      return createViteServer({
        server: { middlewareMode: true },
        appType: "spa",
      });
    }).then((vite) => {
      app.use(vite.middlewares);
      app.listen(PORT, "0.0.0.0", () => {
        console.log(`Server running at http://0.0.0.0:${PORT}`);
      });
    }).catch((err) => {
      console.error("Error starting Vite server:", err);
    });
  } else {
    debugLog("Starting in PRODUCTION mode serving dist folder");
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      if (req.url.startsWith('/api/')) {
        return res.status(404).json({ error: "API not found" });
      }
      res.sendFile(path.join(distPath, "index.html"));
    });
    app.listen(PORT, "0.0.0.0", () => {
      console.log(`Server running at http://0.0.0.0:${PORT}`);
    });
  }
} else {
  debugLog("Initialized Express app in SERVERLESS mode");
}

export default app;
