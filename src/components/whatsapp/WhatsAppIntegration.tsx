import React, { useState } from 'react';
import { useApp } from '../../context/AppContext';
import { 
  Send, 
  Radio, 
  RefreshCw, 
  CheckCircle2, 
  AlertTriangle, 
  ShieldCheck, 
  MessageSquare, 
  Layers, 
  Terminal, 
  Check, 
  Copy,
  ExternalLink,
  Coins,
  Zap
} from 'lucide-react';

export const WhatsAppIntegration: React.FC = () => {
  const {
    wabaConfig,
    templates,
    updateWabaConfig,
    syncTemplatesFromMeta,
    sendTestOutboundMessage
  } = useApp();

  const [isSyncing, setIsSyncing] = useState(false);
  const [activeTab, setActiveTab] = useState<'config' | 'templates'>('templates');

  // Test Outbound State
  const [testToPhone, setTestToPhone] = useState('+14155552671');
  const [testMessageText, setTestMessageText] = useState('Hello! This is a test message from Webcraft Solution WhatsApp Cloud API.');
  const [testOutboundCategory, setTestOutboundCategory] = useState<'UTILITY' | 'MARKETING'>('UTILITY');
  const [outboundStatus, setOutboundStatus] = useState<string | null>(null);

  const handleSyncClick = async () => {
    setIsSyncing(true);
    await syncTemplatesFromMeta();
    setIsSyncing(false);
  };

  const handleSendTestOutbound = async (e: React.FormEvent) => {
    e.preventDefault();
    setOutboundStatus('Dispatching message through Meta WhatsApp Cloud API...');
    try {
      const res = await sendTestOutboundMessage(testToPhone, testMessageText, testOutboundCategory);
      if (res.success) {
        setOutboundStatus(`Success: Dispatched message to ${testToPhone}. Meta WAMID: ${res.wamid || 'Confirmed'}. Consumed 1 ${testOutboundCategory} credit.`);
      } else {
        setOutboundStatus(`Failed: ${res.error}`);
      }
    } catch (err: any) {
      setOutboundStatus(`Failed: ${err?.message || 'API dispatch error'}`);
    }
    setTimeout(() => setOutboundStatus(null), 8000);
  };

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-800 pb-5">
        <div>
          <div className="flex items-center space-x-2">
            <span className="bg-green-500/10 text-green-400 border border-green-500/30 text-[10px] font-bold px-2 py-0.5 rounded uppercase tracking-wider">
              P0 Requirement
            </span>
            <h1 className="text-xl font-bold text-white tracking-tight">
              Meta WhatsApp Cloud API Integration & Webhooks
            </h1>
          </div>
          <p className="text-xs text-slate-400 mt-1">
            Token verification, Meta Graph API v21 synchronization, HMAC-SHA256 signature verification & error handling.
          </p>
        </div>

        <div className="flex items-center space-x-3">
          <button
            onClick={handleSyncClick}
            disabled={isSyncing}
            className="flex items-center space-x-1.5 px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs font-semibold transition"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-emerald-400 ${isSyncing ? 'animate-spin' : ''}`} />
            <span>{isSyncing ? 'Syncing with Meta...' : 'Sync Meta Templates'}</span>
          </button>
        </div>
      </div>

      {/* Connectivity & Health Status Card */}
      <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-lg">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-center space-x-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-500/20 border border-emerald-500/40 flex items-center justify-center text-emerald-400">
              <Radio className="w-5 h-5 animate-pulse" />
            </div>
            <div>
              <div className="flex items-center space-x-2">
                <h2 className="text-base font-bold text-white">{wabaConfig.verifiedName}</h2>
                <span className="bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 text-[10px] font-bold px-2 py-0.5 rounded uppercase">
                  Verified Official WABA
                </span>
              </div>
              <p className="text-xs text-slate-400 font-mono mt-0.5">
                Display: {wabaConfig.displayPhoneNumber} &bull; Phone ID: {wabaConfig.phoneNumberId}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs">
            <div className="bg-slate-950 px-3 py-1.5 rounded-lg border border-slate-800">
              <span className="text-slate-400 text-[10px] uppercase block">Quality Rating</span>
              <strong className="text-emerald-400 font-bold">{wabaConfig.qualityRating} (High)</strong>
            </div>
            <div className="bg-slate-950 px-3 py-1.5 rounded-lg border border-slate-800">
              <span className="text-slate-400 text-[10px] uppercase block">Messaging Tier</span>
              <strong className="text-indigo-400 font-bold">{wabaConfig.metaTier} / 24h</strong>
            </div>
            <div className="bg-slate-950 px-3 py-1.5 rounded-lg border border-slate-800">
              <span className="text-slate-400 text-[10px] uppercase block">HMAC Signature</span>
              <strong className="text-emerald-400 font-bold">SHA-256 Active</strong>
            </div>
          </div>
        </div>
      </div>

      {/* Sub-Tabs */}
      <div className="flex border-b border-slate-800 space-x-6 text-xs font-semibold">
        <button
          onClick={() => setActiveTab('templates')}
          className={`pb-3 flex items-center space-x-2 border-b-2 transition ${
            activeTab === 'templates'
              ? 'border-emerald-500 text-emerald-400'
              : 'border-transparent text-slate-400 hover:text-slate-200'
          }`}
        >
          <Layers className="w-4 h-4" />
          <span>Meta Message Templates ({templates.length})</span>
        </button>

        <button
          onClick={() => setActiveTab('config')}
          className={`pb-3 flex items-center space-x-2 border-b-2 transition ${
            activeTab === 'config'
              ? 'border-emerald-500 text-emerald-400'
              : 'border-transparent text-slate-400 hover:text-slate-200'
          }`}
        >
          <Send className="w-4 h-4" />
          <span>Cloud API Credentials & Outbound Tester</span>
        </button>
      </div>

      {/* TAB 1: TEMPLATES */}
      {activeTab === 'templates' && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {templates.map((tpl) => (
              <div key={tpl.id} className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-lg space-y-3 flex flex-col justify-between">
                <div>
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-xs font-bold text-white">{tpl.name}</span>
                    <div className="flex items-center space-x-1.5">
                      <span className={`px-2 py-0.5 rounded text-[10px] font-bold border uppercase ${
                        tpl.category === 'MARKETING'
                          ? 'bg-indigo-500/10 text-indigo-300 border-indigo-500/30'
                          : tpl.category === 'UTILITY'
                          ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30'
                          : 'bg-amber-500/10 text-amber-300 border-amber-500/30'
                      }`}>
                        {tpl.category}
                      </span>
                      <span className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase border ${
                        tpl.status === 'APPROVED'
                          ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'
                          : 'bg-rose-500/10 text-rose-400 border-rose-500/30'
                      }`}>
                        {tpl.status}
                      </span>
                    </div>
                  </div>

                  {tpl.rejectionReason && (
                    <div className="mt-2 p-2.5 rounded bg-rose-950/40 border border-rose-500/40 text-[11px] text-rose-300">
                      <strong>Meta Policy Rejection:</strong> {tpl.rejectionReason}
                    </div>
                  )}

                  {/* WhatsApp Preview Bubble */}
                  <div className="mt-3 p-3.5 rounded-lg bg-emerald-950/20 border border-emerald-900/40 text-xs text-slate-200 font-sans space-y-1.5">
                    {tpl.headerText && (
                      <div className="font-bold text-white text-xs">{tpl.headerText}</div>
                    )}
                    <p className="leading-relaxed whitespace-pre-wrap">{tpl.bodyText}</p>
                    {tpl.footerText && (
                      <div className="text-[10px] text-slate-400 pt-1">{tpl.footerText}</div>
                    )}
                  </div>

                  {/* Buttons preview */}
                  {tpl.buttons.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {tpl.buttons.map((b, i) => (
                        <div key={i} className="px-2.5 py-1 rounded bg-slate-800 text-[11px] font-semibold text-emerald-300 border border-slate-700">
                          {b.text} {b.type === 'URL' && '↗'}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="pt-3 border-t border-slate-800 text-[10px] text-slate-400 flex items-center justify-between font-mono">
                  <span>Language: {tpl.language} &bull; Variables: {tpl.variablesCount}</span>
                  <span>Synced: {new Date(tpl.lastSyncedAt).toLocaleTimeString()}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* TAB 3: CONFIG & DIRECT OUTBOUND */}
      {activeTab === 'config' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-lg space-y-4 text-xs">
            <h2 className="text-sm font-bold text-white flex items-center space-x-2">
              <Send className="w-4 h-4 text-indigo-400" />
              <span>Direct Outbound Dispatch Test</span>
            </h2>

            <form onSubmit={handleSendTestOutbound} className="space-y-3">
              <div>
                <label className="block text-slate-400 mb-1">Recipient Phone Number (E.164)</label>
                <input
                  type="text"
                  value={testToPhone}
                  onChange={(e) => setTestToPhone(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg p-2 text-white font-mono"
                  required
                />
              </div>

              <div>
                <label className="block text-slate-400 mb-1">Credit Deduction Category</label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setTestOutboundCategory('UTILITY')}
                    className={`p-2 rounded-lg border text-left font-semibold flex items-center space-x-2 ${
                      testOutboundCategory === 'UTILITY'
                        ? 'bg-emerald-600/20 border-emerald-500 text-emerald-300'
                        : 'bg-slate-950 border-slate-800 text-slate-400'
                    }`}
                  >
                    <Zap className="w-3.5 h-3.5 text-emerald-400" />
                    <span>Utility (1 Credit)</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setTestOutboundCategory('MARKETING')}
                    className={`p-2 rounded-lg border text-left font-semibold flex items-center space-x-2 ${
                      testOutboundCategory === 'MARKETING'
                        ? 'bg-indigo-600/20 border-indigo-500 text-indigo-300'
                        : 'bg-slate-950 border-slate-800 text-slate-400'
                    }`}
                  >
                    <Coins className="w-3.5 h-3.5 text-indigo-400" />
                    <span>Marketing (1 Credit)</span>
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-slate-400 mb-1">Message Text</label>
                <textarea
                  rows={3}
                  value={testMessageText}
                  onChange={(e) => setTestMessageText(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg p-2 text-white"
                  required
                />
              </div>

              <button
                type="submit"
                className="w-full py-2 bg-indigo-600 hover:bg-indigo-500 text-white font-bold rounded-lg transition"
              >
                Dispatch Test Message
              </button>

              {outboundStatus && (
                <div className={`p-3 rounded-lg text-xs font-medium ${
                  outboundStatus.startsWith('Success')
                    ? 'bg-emerald-950/40 border border-emerald-500/40 text-emerald-300'
                    : 'bg-rose-950/40 border border-rose-500/40 text-rose-300'
                }`}>
                  {outboundStatus}
                </div>
              )}
            </form>
          </div>

          <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-lg space-y-3 text-xs">
            <h2 className="text-sm font-bold text-white">Meta Cloud API Production Credentials</h2>
            <div className="p-3 bg-slate-950 rounded-lg border border-slate-800 space-y-2">
              <div>
                <span className="text-slate-400 block text-[10px] uppercase">WABA Account ID</span>
                <span className="font-mono text-white font-semibold">{wabaConfig.wabaId}</span>
              </div>
              <div>
                <span className="text-slate-400 block text-[10px] uppercase">Phone Number ID</span>
                <span className="font-mono text-white font-semibold">{wabaConfig.phoneNumberId}</span>
              </div>
              <div>
                <span className="text-slate-400 block text-[10px] uppercase">System User Token (Encrypted)</span>
                <span className="font-mono text-slate-300">{wabaConfig.accessTokenMasked}</span>
              </div>
              <div>
                <span className="text-slate-400 block text-[10px] uppercase">Webhook Verify Token</span>
                <span className="font-mono text-slate-300">{wabaConfig.webhookVerifyToken}</span>
              </div>
            </div>
            <p className="text-[11px] text-slate-400">
              Configured for Graph API v21.0. Webhook endpoint routes incoming delivery receipts directly to background batch workers.
            </p>
          </div>
        </div>
      )}
    </div>
  );
};
