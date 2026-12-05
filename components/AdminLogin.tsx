import React, { useState } from 'react';
import { X, ShieldAlert, Terminal, Eye, EyeOff, Loader2, Mail, Lock } from 'lucide-react';
import { Logo } from './Logo';
import { supabase } from '../services/supabaseClient';

interface AdminLoginProps {
  onSuccess: () => void;
  onClose: () => void;
}

export const AdminLogin: React.FC<AdminLoginProps> = ({ onSuccess, onClose }) => {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [verifyingStep, setVerifyingStep] = useState<string>('');

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setIsLoading(true);
    setVerifyingStep('AUTENTICANDO CONTRA SUPABASE AUTH...');

    try {
      if (!supabase) {
        throw new Error('Cliente de Supabase no inicializado.');
      }

      const cleanEmail = email.trim().toLowerCase();
      if (!cleanEmail || !password) {
        throw new Error('Ingresa correo y contraseña administrativos.');
      }

      const { data: authData, error: authError } = await supabase.auth.signInWithPassword({
        email: cleanEmail,
        password
      });

      if (authError || !authData?.session?.access_token) {
        throw new Error(authError?.message || 'Credenciales inválidas en Supabase Auth.');
      }

      setVerifyingStep('VALIDANDO ROL ADMINISTRATIVO EN BACKEND (profiles.role)...');

      const verifyRes = await fetch('/api/v1/admin/verify', {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${authData.session.access_token}`
        }
      });

      if (!verifyRes.ok) {
        await supabase.auth.signOut().catch(() => {});
        sessionStorage.removeItem('justino_admin_active');
        const errPayload = await verifyRes.json().catch(() => ({}));
        throw new Error(
          errPayload.error ||
          'Acceso denegado: tu cuenta no cuenta con rol administrativo autorizado en profiles.role.'
        );
      }

      setVerifyingStep('ACCESO ADMINISTRATIVO VERIFICADO. CARGANDO PANEL...');
      sessionStorage.setItem('justino_admin_active', 'true');
      localStorage.setItem('justino_access_token', authData.session.access_token);

      onSuccess();
    } catch (err: any) {
      setError(err.message || 'FALLO EN LA VERIFICACIÓN DE ACCESO ADMINISTRATIVO.');
    } finally {
      setIsLoading(false);
      setVerifyingStep('');
    }
  };

  return (
    <div className="min-h-screen bg-[#030712] text-slate-100 flex items-center justify-center p-4 relative overflow-hidden font-mono selection:bg-emerald-500 selection:text-black">
      
      {/* CYBERPUNK BACKGROUND GRID & NEON AMBIENCE */}
      <div className="absolute inset-0 bg-[linear-gradient(to_right,#06b6d410_1px,transparent_1px),linear-gradient(to_bottom,#10b98110_1px,transparent_1px)] bg-[size:32px_32px] pointer-events-none" />
      <div className="absolute top-1/4 left-1/3 w-96 h-96 bg-emerald-500/10 rounded-full blur-[120px] pointer-events-none" />
      <div className="absolute bottom-1/3 right-1/4 w-96 h-96 bg-cyan-500/10 rounded-full blur-[120px] pointer-events-none" />

      {/* TERMINAL CRT SCANLINE OVERLAY */}
      <div className="absolute inset-0 pointer-events-none bg-[radial-gradient(ellipse_at_center,transparent_50%,rgba(0,0,0,0.7)_100%)]" />

      <div className="w-full max-w-lg bg-[#070d1d]/90 backdrop-blur-xl border border-emerald-500/30 rounded-2xl shadow-[0_0_50px_rgba(16,185,129,0.15)] relative z-10 overflow-hidden">
        
        {/* TOP STATUS BAR */}
        <div className="px-6 py-4 bg-black/60 border-b border-emerald-500/20 flex justify-between items-center text-xs">
          <div className="flex items-center gap-2">
            <span className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse shadow-[0_0_8px_#10b981]" />
            <span className="text-emerald-400 font-bold tracking-widest uppercase">HERMES CONSOLE</span>
            <span className="text-slate-600">|</span>
            <span className="text-cyan-400 tracking-wider">SUPABASE AUTH + RBAC</span>
          </div>
          <button 
            onClick={onClose} 
            className="text-slate-500 hover:text-red-400 transition-colors p-1 flex items-center gap-1 hover:bg-white/5 rounded"
            title="Abortar acceso"
          >
            <span className="text-[10px]">[ESC // VOLVER]</span>
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-8 space-y-6">
          
          {/* LOGO & TERMINAL BANNER */}
          <div className="text-center space-y-2 border-b border-white/5 pb-6">
            <div className="inline-flex items-center justify-center p-3 bg-emerald-950/40 border border-emerald-500/40 rounded-xl mb-2 shadow-[0_0_20px_rgba(16,185,129,0.2)]">
              <Logo className="w-8 h-8 text-emerald-400" />
            </div>
            <h2 className="text-2xl font-black tracking-tight text-white uppercase flex items-center justify-center gap-2">
              <Terminal className="w-5 h-5 text-emerald-400 inline" />
              Terminal de Control Hermes
            </h2>
            <p className="text-xs text-slate-400 tracking-wide">
              Panel Maestro de Operaciones &middot; Autenticación Unificada Supabase
            </p>
          </div>

          {/* CREDENTIALS FORM */}
          <form onSubmit={handleLogin} className="space-y-4">
            
            {/* FIELD 1: CORREO */}
            <div>
              <label className="block text-[11px] font-bold text-emerald-400 mb-1.5 uppercase tracking-wider flex items-center justify-between">
                <span>[01] CORREO ADMINISTRATIVO</span>
                <span className="text-[9px] text-slate-500">SUPABASE AUTH</span>
              </label>
              <div className="relative">
                <input 
                  type="email" 
                  autoFocus
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="w-full bg-black/80 border border-emerald-500/30 rounded-xl py-3 px-4 pr-10 text-white text-sm focus:border-emerald-400 focus:outline-none focus:ring-1 focus:ring-emerald-400 transition-all font-mono placeholder:text-slate-600"
                  placeholder="admin@dominio.com"
                />
                <Mail className="w-4 h-4 text-emerald-500/50 absolute right-3.5 top-3.5 pointer-events-none" />
              </div>
            </div>

            {/* FIELD 2: CONTRASEÑA */}
            <div>
              <label className="block text-[11px] font-bold text-cyan-400 mb-1.5 uppercase tracking-wider flex items-center justify-between">
                <span>[02] CONTRASEÑA</span>
                <span className="text-[9px] text-slate-500">JWT + PROFILES.ROLE</span>
              </label>
              <div className="relative">
                <input 
                  type={showPassword ? "text" : "password"} 
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full bg-black/80 border border-cyan-500/30 rounded-xl py-3 px-4 pr-10 text-white text-sm focus:border-cyan-400 focus:outline-none focus:ring-1 focus:ring-cyan-400 transition-all font-mono placeholder:text-slate-600"
                  placeholder="••••••••••••"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-3.5 top-3.5 text-slate-500 hover:text-cyan-400 transition-colors"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            {/* ERROR ALERT */}
            {error && (
              <div className="flex items-center gap-3 text-red-400 text-xs bg-red-950/40 p-3.5 rounded-xl border border-red-500/40">
                <ShieldAlert className="w-4 h-4 shrink-0 text-red-400" />
                <span>{error}</span>
              </div>
            )}

            {/* PROGRESS FEEDBACK */}
            {isLoading && (
              <div className="bg-emerald-950/30 border border-emerald-500/30 rounded-xl p-3 text-xs text-emerald-400 flex items-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                <span className="tracking-wide animate-pulse">{verifyingStep}</span>
              </div>
            )}

            {/* SUBMIT BUTTON */}
            <button 
              type="submit"
              disabled={isLoading}
              className="w-full py-4 mt-2 bg-gradient-to-r from-emerald-600 via-teal-500 to-emerald-500 hover:from-emerald-500 hover:to-teal-400 text-black font-black text-sm tracking-wider uppercase rounded-xl transition-all flex items-center justify-center gap-2 shadow-[0_0_25px_rgba(16,185,129,0.4)] disabled:opacity-50 hover:scale-[1.01] active:scale-[0.99] cursor-pointer"
            >
              {isLoading ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  VERIFICANDO SESIÓN...
                </>
              ) : (
                <>
                  <Lock className="w-4 h-4" />
                  INICIAR SESIÓN ADMINISTRATIVA
                </>
              )}
            </button>
          </form>

          {/* SECURITY FOOTER */}
          <div className="flex items-center justify-between pt-4 border-t border-white/5 text-[11px] text-slate-500">
            <span>SUPABASE JWT VERIFICADO</span>
            <span className="text-slate-600">RBAC: profiles.role = &apos;admin&apos;</span>
          </div>

        </div>

      </div>
    </div>
  );
};

