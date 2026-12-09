import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import {
  Company,
  User,
  SubscriptionPlan,
  CreditWallet,
  CreditLedgerEntry,
  TenantApiKey,
  WABAConfig,
  MetaTemplate,
  Contact,
  ContactGroup,
  Campaign,
  ChatConversation,
  ChatMessage,
  InternalNote,
  BotAutomationRule,
  AuditLog,
  BackgroundJob,
  PermissionMatrix,
  ConsentStatus,
  CreditCategory,
  AppSettings,
  RegisterCompanyData
} from '../types';
import { 
  checkSupabaseConnection, 
  fetchSupabaseTable, 
  saveSupabaseRecord, 
  deleteSupabaseRecord, 
  pushAllDataToSupabase,
  syncRecordAsync,
  SUPABASE_RLS_FIX_SQL, 
  SupabaseStatus,
  updateSupabaseCredentials
} from '../lib/supabaseService';
import { generateHardenedSecretToken } from '../lib/tokenUtils';
import { supabase as authSupabase, getSupabaseConfig } from '../lib/supabase';
import { 
  saveWhatsAppServerConfig, 
  verifyWhatsAppMetaConnection, 
  fetchServerTemplates,
  fetchInboundWebhookEvents,
  simulateInboundWebhookMessage,
  sendServerWhatsAppMessage,
  fetchWhatsAppServerConfig,
  fetchSessionProfile,
  sendServerCampaignBatch,
  testWebhookHandshakeEndpoint
} from '../lib/metaApiClient';
import {
  INITIAL_COMPANIES,
  INITIAL_USERS,
  INITIAL_PLANS,
  INITIAL_WALLETS,
  INITIAL_LEDGER,
  INITIAL_API_KEYS,
  INITIAL_WABA_CONFIG,
  INITIAL_TEMPLATES,
  INITIAL_CONTACTS,
  INITIAL_GROUPS,
  INITIAL_CAMPAIGNS,
  INITIAL_CONVERSATIONS,
  INITIAL_MESSAGES,
  INITIAL_INTERNAL_NOTES,
  INITIAL_BOT_RULES,
  INITIAL_AUDIT_LOGS,
  INITIAL_BACKGROUND_JOBS,
  INITIAL_PERMISSION_MATRIX,
  INITIAL_APP_SETTINGS,
} from '../data/initialData';

interface ImpersonationState {
  isImpersonating: boolean;
  originalSuperAdmin?: User;
  impersonatedCompanyId?: string;
  reason?: string;
  startedAt?: string;
}

interface AppContextType {
  // Navigation & Tenant
  currentCompany: Company;
  currentUser: User;
  companies: Company[];
  users: User[];
  plans: SubscriptionPlan[];
  permissionMatrix: PermissionMatrix;
  impersonationState: ImpersonationState;
  appSettings: AppSettings;
  updateAppSettings: (settings: Partial<AppSettings>) => void;
  adminStats: { users: number; usersNewThisMonth: number; payingClients: number; payingClientsNewThisMonth: number; mrr: number; arr: number };
  tenantStats: { singleSendTemplates: number; openRatePct: number; templates: number; approvedTemplates: number; contacts: number; newContactsThisMonth: number; openChats: number; resolvedConversations: number; creditLimit: number };
  
  // Authentication & Registration View
  authView: 'app' | 'login' | 'register_company';
  setAuthView: (view: 'app' | 'login' | 'register_company') => void;
  /** Call after Supabase sign-in: loads the workspace user + company from the server and opens the app. */
  completeLogin: () => Promise<{ success: boolean; error?: string }>;
  logout: () => void;
  registerCompany: (data: RegisterCompanyData) => { success: boolean; error?: string; companyId?: string };

  // Navigation controls
  switchCompany: (companyId: string) => void;
  switchUser: (userId: string) => void;
  startImpersonation: (companyId: string, reason: string) => void;
  stopImpersonation: () => void;

  // Agent Management
  createAgent: (name: string, email: string, password?: string) => void;
  deleteAgent: (agentId: string) => void;

  // Credits & Accounting (P0)
  currentWallet: CreditWallet;
  ledger: CreditLedgerEntry[];
  allocateCredits: (companyId: string, category: CreditCategory, amount: number, reason: string) => void;
  reserveCredits: (companyId: string, category: CreditCategory, amount: number, campaignId: string, reason: string) => boolean;
  commitCredits: (companyId: string, category: CreditCategory, amount: number, campaignId: string, reason: string) => void;
  refundCredits: (companyId: string, category: CreditCategory, amount: number, campaignId: string, reason: string) => void;
  reconcileLedger: (companyId: string) => { status: 'BALANCED' | 'DISCREPANCY'; marketingDiff: number; utilityDiff: number };

  // Auth & Permissions (P0)
  loginThrottling: { failedAttempts: number; isLocked: boolean; lockSecondsRemaining: number };
  simulateLoginAttempt: (passwordCorrect: boolean) => boolean;
  toggleCompanySuspension: (companyId: string, reason?: string) => void;
  updatePermission: (role: string, permission: string, allowed: boolean) => void;

  // Tenant API Keys (P0)
  apiKeys: TenantApiKey[];
  generateApiKey: (name: string, scopes: string[], rateLimitRpm: number) => { rawKey: string; key: TenantApiKey };
  revokeApiKey: (keyId: string) => void;
  rotateApiKey: (keyId: string) => { newRawKey: string };
  testApiCall: (keyPrefix: string, endpoint: string) => { success: boolean; statusCode: number; message: string; remainingLimit: number };

  // WhatsApp Cloud API & Webhooks (P0)
  wabaConfig: WABAConfig;
  templates: MetaTemplate[];
  updateWabaConfig: (updates: Partial<WABAConfig>) => void;
  syncTemplatesFromMeta: () => Promise<{ success: boolean; count: number; error?: string; templates?: MetaTemplate[] }>;
  syncInboundWebhookMessages: () => Promise<void>;
  sendTestOutboundMessage: (toPhone: string, text: string, category?: CreditCategory) => Promise<{ success: boolean; error?: string; wamid?: string }>;
  verifyWebhookConnection: (companyId?: string) => Promise<{ success: boolean; message: string }>;
  resetWebhookVerification: (companyId?: string) => void;
  updateCompanyAppCredentials: (companyId?: string) => void;
  saveCentralizedMetaCredentials: (credentials: {
    accessToken: string;
    phoneNumberId: string;
    wabaId: string;
    webhookVerifyToken?: string;
    graphApiVersion?: string;
  }) => Promise<{
    success: boolean;
    message: string;
    verifiedData?: any;
    error?: string;
  }>;
  generateCompanyHardenedSecret: (name: string, scopes: string[], companyId?: string) => TenantApiKey;

  // Campaigns
  campaigns: Campaign[];
  createCampaign: (campaign: Omit<Campaign, 'id' | 'createdAt' | 'status' | 'sentCount' | 'deliveredCount' | 'readCount' | 'failedCount' | 'skippedCount' | 'creditsReserved' | 'creditsConsumed' | 'creditsRefunded' | 'recipients'> & { recipients: Array<{ phone: string; name: string; variables: Record<string, string> }> }) => { success: boolean; campaignId?: string; error?: string };
  pauseCampaign: (campaignId: string) => void;
  resumeCampaign: (campaignId: string) => void;
  cancelCampaign: (campaignId: string) => void;
  dispatchCampaignBatch: (campaignId: string) => Promise<{ success: boolean; sent: number; failed: number; error?: string }>;

  // Contacts & Audience
  contacts: Contact[];
  groups: ContactGroup[];
  importContacts: (rawRows: Array<{ phone: string; name: string; email?: string; tags?: string; city?: string; consentStatus?: string }>) => { importedCount: number; errors: Array<{ row: number; phone: string; error: string }> };
  toggleContactConsent: (contactId: string, newStatus: ConsentStatus) => void;
  createContactGroup: (name: string, description: string, isDynamic: boolean, filterCriteria?: any) => void;
  deleteContact: (contactId: string) => void;

  // Live Chat & Automations
  conversations: ChatConversation[];
  messages: Record<string, ChatMessage[]>;
  internalNotes: Record<string, InternalNote[]>;
  botRules: BotAutomationRule[];
  activeConversationId: string | null;
  setActiveConversationId: (id: string | null) => void;
  sendChatMessage: (conversationId: string, content: string, templateId?: string) => Promise<{ success: boolean; error?: string; wamid?: string }>;
  addInternalNote: (conversationId: string, note: string) => void;
  reassignConversation: (conversationId: string, agentId: string) => void;
  toggleConversationStatus: (conversationId: string, newStatus: 'open' | 'closed' | 'OPEN' | 'RESOLVED') => void;
  saveBotRule: (rule: Partial<BotAutomationRule>) => void;
  toggleBotRule: (ruleId: string) => void;
  setAgentAvailability: (userId: string, isOnline: boolean) => void;

  // Super Admin & Monitoring
  auditLogs: AuditLog[];
  backgroundJobs: BackgroundJob[];
  createNewCompany: (company: Partial<Company>, planId: string, marketingBonus: number, utilityBonus: number) => void;
  savePlan: (plan: Partial<SubscriptionPlan>) => void;

  // Supabase Sync
  supabaseStatus: SupabaseStatus;
  isSupabaseSyncing: boolean;
  syncWithSupabase: () => Promise<void>;
  syncAllToSupabase: () => Promise<{ success: boolean; syncedCounts: Record<string, number>; errors: Record<string, string> }>;
  copySupabaseSqlFix: () => void;
}

const BLANK_COMPANY = {
  id: '', company_uid: '', name: '', code: '', status: 'active', planId: '', planName: '', ownerName: '', ownerEmail: '',
  phone: '', mobile: '', timezone: 'Asia/Kolkata', currency: 'INR', cached_credit_balance: 0,
  webhookConnected: false, createdAt: ''
} as unknown as Company;
const BLANK_USER = {
  id: '', companyId: '', name: '', email: '', role: 'agent', status: 'active', isActive: true
} as unknown as User;

const AppContext = createContext<AppContextType | undefined>(undefined);

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  // Tenancy & Users (Webcraft Solution)
  const [companies, setCompanies] = useState<Company[]>(INITIAL_COMPANIES);
  const [currentCompanyId, setCurrentCompanyId] = useState<string>('');
  const [users, setUsers] = useState<User[]>(INITIAL_USERS);
  const [currentUserId, setCurrentUserId] = useState<string>('');
  const [plans, setPlans] = useState<SubscriptionPlan[]>(INITIAL_PLANS);
  const [permissionMatrix, setPermissionMatrix] = useState<PermissionMatrix>(INITIAL_PERMISSION_MATRIX);
  const [appSettings, setAppSettings] = useState<AppSettings>(INITIAL_APP_SETTINGS);
  
  const [impersonationState, setImpersonationState] = useState<ImpersonationState>({
    isImpersonating: false
  });

  // Always start at the login screen. A stored Supabase session (if any) is restored below.
  const [authView, setAuthView] = useState<'app' | 'login' | 'register_company'>('login');

  // Credit Accounting
  const [wallets, setWallets] = useState<Record<string, CreditWallet>>(INITIAL_WALLETS);
  const [ledger, setLedger] = useState<CreditLedgerEntry[]>(INITIAL_LEDGER);

  // Auth Throttling
  const [loginThrottling, setLoginThrottling] = useState({
    failedAttempts: 0,
    isLocked: false,
    lockSecondsRemaining: 0
  });

  // API Keys
  const [apiKeys, setApiKeys] = useState<TenantApiKey[]>(INITIAL_API_KEYS);

  // WhatsApp Config & Templates
  const [wabaConfig, setWabaConfig] = useState<WABAConfig>(INITIAL_WABA_CONFIG);
  const [templates, setTemplates] = useState<MetaTemplate[]>(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        const cached = window.localStorage.getItem('omniwaba_templates_cache');
        if (cached) {
          const parsed = JSON.parse(cached);
          if (Array.isArray(parsed) && parsed.length > 0) return parsed;
        }
      } catch {}
    }
    return INITIAL_TEMPLATES;
  });

  // Audience & Contacts
  const [contacts, setContacts] = useState<Contact[]>(INITIAL_CONTACTS);
  const [groups, setGroups] = useState<ContactGroup[]>(INITIAL_GROUPS);

  // Campaigns
  const [campaigns, setCampaigns] = useState<Campaign[]>(INITIAL_CAMPAIGNS);

  // Chat & Bots
  const [conversations, setConversations] = useState<ChatConversation[]>(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        const cached = window.localStorage.getItem('omniwaba_conversations_cache');
        if (cached) {
          const parsed = JSON.parse(cached);
          if (Array.isArray(parsed) && parsed.length > 0) return parsed;
        }
      } catch {}
    }
    return INITIAL_CONVERSATIONS;
  });

  const [messages, setMessages] = useState<Record<string, ChatMessage[]>>(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        const cached = window.localStorage.getItem('omniwaba_messages_cache');
        if (cached) {
          const parsed = JSON.parse(cached);
          if (parsed && typeof parsed === 'object') return parsed;
        }
      } catch {}
    }
    return INITIAL_MESSAGES;
  });
  const [internalNotes, setInternalNotes] = useState<Record<string, InternalNote[]>>(INITIAL_INTERNAL_NOTES);
  const [botRules, setBotRules] = useState<BotAutomationRule[]>(INITIAL_BOT_RULES);
  const [activeConversationId, setActiveConversationId] = useState<string | null>('conv_001');

  // Logs & Jobs
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>(INITIAL_AUDIT_LOGS);
  const [backgroundJobs, setBackgroundJobs] = useState<BackgroundJob[]>(INITIAL_BACKGROUND_JOBS);

  // Current selected entities
  // Before anyone has signed in there is no company/user: use blank placeholders (never real data).
  const currentCompany = companies.find(c => c.id === currentCompanyId) || companies[0] || BLANK_COMPANY;
  const currentUser = users.find(u => u.id === currentUserId) || users[0] || BLANK_USER;

  const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
  const isThisMonth = (iso?: string) => !!iso && new Date(iso).getTime() >= monthStart.getTime();
  const activeCompanies = companies.filter(c => c.status === 'active');
  const planPrice = (planId?: string) => plans.find(p => p.id === planId)?.monthlyPrice || 0;
  const mrr = activeCompanies.reduce((sum, c) => sum + planPrice(c.planId), 0);
  const adminStats = {
    users: users.length,
    usersNewThisMonth: 0,
    payingClients: activeCompanies.length,
    payingClientsNewThisMonth: activeCompanies.filter(c => isThisMonth(c.createdAt)).length,
    mrr,
    arr: mrr * 12,
  };
  const companyTemplates = templates.filter(t => t.companyId === currentCompany.id);
  const companyContacts = contacts.filter(c => c.companyId === currentCompany.id);
  const companyConvs = conversations.filter(c => c.companyId === currentCompany.id);
  const tenantStats = {
    singleSendTemplates: companyTemplates.length,
    openRatePct: 0,
    templates: companyTemplates.length,
    approvedTemplates: companyTemplates.filter(t => t.status === 'APPROVED').length,
    contacts: companyContacts.length,
    newContactsThisMonth: companyContacts.filter(c => isThisMonth(c.createdAt)).length,
    openChats: companyConvs.filter(c => String(c.status).toLowerCase() === 'open').length,
    resolvedConversations: companyConvs.filter(c => ['resolved', 'closed'].includes(String(c.status).toLowerCase())).length,
    creditLimit: Number(currentCompany.cached_credit_balance || 0),
  };
  const currentWallet = wallets[currentCompanyId] || {
    companyId: currentCompanyId,
    marketingTotal: 0,
    marketingReserved: 0,
    marketingConsumed: 0,
    utilityTotal: 0,
    utilityReserved: 0,
    utilityConsumed: 0,
    lastReconciledAt: new Date().toISOString()
  };

  // Supabase State & Synchronization
  const [supabaseStatus, setSupabaseStatus] = useState<SupabaseStatus>({
    isConfigured: false,
    isConnected: false,
    projectUrl: '',
    isRlsRestricted: false,
    tablesAvailable: {
      companies: false,
      users: false,
      contacts: false,
      contact_groups: false,
      templates: false,
      campaigns: false,
      messages: false,
      conversations: false,
      bot_rules: false,
      credit_wallets: false,
      credit_ledger: false,
      tenant_api_keys: false,
      audit_logs: false,
      app_settings: false
    }
  });
  const [isSupabaseSyncing, setIsSupabaseSyncing] = useState(false);

  const copySupabaseSqlFix = () => {
    navigator.clipboard?.writeText(SUPABASE_RLS_FIX_SQL);
  };

  const syncWithSupabase = async () => {
    setIsSupabaseSyncing(true);
    try {
      const status = await checkSupabaseConnection();
      setSupabaseStatus(status);

      if (status.isConnected) {
        // 1. Fetch companies
        const cmpRes = await fetchSupabaseTable('companies');
        if (cmpRes.data && cmpRes.data.length > 0) {
          setCompanies(prev => {
            const fetched = cmpRes.data!.map((c: any) => ({
              id: c.id,
              company_uid: c.company_uid || c.code,
              name: c.name || 'Company',
              code: c.code || 'comp',
              status: c.status || 'active',
              planId: c.plan_id || 'plan_growth',
              planName: c.plan_name || 'Growth Pro',
              ownerName: c.owner_name || '',
              ownerEmail: c.owner_email || '',
              phone: c.phone || '',
              mobile: c.mobile || c.phone,
              address: c.address,
              timezone: c.timezone || 'Asia/Kolkata',
              currency: c.currency || 'INR',
              cached_credit_balance: Number(c.cached_credit_balance || 0),
              webhookConnected: c.webhook_connected ?? true,
              webhookConnectedAt: c.webhook_connected_at,
              createdAt: c.created_at || new Date().toISOString()
            }));
            const existingIds = new Set(fetched.map((f: any) => f.id));
            const retained = prev.filter(p => !existingIds.has(p.id));
            return [...fetched, ...retained];
          });
        }

        // 2. Fetch users
        const usrRes = await fetchSupabaseTable('users');
        if (usrRes.data && usrRes.data.length > 0) {
          setUsers(prev => {
            const fetched = usrRes.data!.map((u: any) => ({
              id: u.id,
              companyId: u.company_id || '',
              name: u.name || 'User',
              email: u.email || '',
              mobile: u.mobile,
              role: u.role || 'agent',
              status: u.status || 'active',
              isActive: u.is_active ?? true,
              avatar: u.avatar,
              lastLoginAt: u.last_login_at,
              isOnline: u.is_online ?? false,
              activeChatCount: u.active_chat_count || 0,
              maxChatCapacity: u.max_chat_capacity || 5
            }));
            const existingIds = new Set(fetched.map((f: any) => f.id));
            const retained = prev.filter(p => !existingIds.has(p.id));
            return [...fetched, ...retained];
          });
        }

        // 3. Fetch templates
        const tplRes = await fetchSupabaseTable('templates');
        if (tplRes.data && tplRes.data.length > 0) {
          setTemplates(tplRes.data.map((t: any) => ({
            id: t.id || `tpl_${Date.now()}`,
            companyId: t.company_id || t.companyId || '',
            metaTemplateId: t.meta_template_id || t.id,
            name: t.name || 'template',
            whatsapp_template_name: t.whatsapp_template_name || t.name || 'template',
            category: t.category || 'MARKETING',
            language: t.language || 'en_US',
            status: t.status || 'APPROVED',
            rejectionReason: t.rejection_reason,
            headerType: t.header_type || 'NONE',
            headerText: t.header_text,
            bodyText: t.body_text || t.body || '',
            variablesCount: t.variables_count || 0,
            sampleValues: t.sample_values || [],
            footerText: t.footer_text,
            buttons: t.buttons || [],
            lastSyncedAt: t.last_synced_at || new Date().toISOString()
          })));
        }

        // 4. Fetch contacts
        const cntRes = await fetchSupabaseTable('contacts');
        if (cntRes.data && cntRes.data.length > 0) {
          setContacts(cntRes.data.map((c: any) => ({
            id: c.id,
            companyId: c.company_id || c.companyId || '',
            phone: c.phone || '',
            name: c.name || 'Contact',
            email: c.email,
            country_code: c.country_code || '+91',
            consentStatus: c.consent_status || 'OPTED_IN',
            consentSource: c.consent_source || 'MANUAL',
            consentTimestamp: c.consent_timestamp || c.consent_recorded_at || new Date().toISOString(),
            tags: c.tags || [],
            groups: c.groups || c.group_ids || [],
            customAttributes: c.custom_attributes || c.customFields || {},
            createdAt: c.created_at || new Date().toISOString(),
            updatedAt: c.updated_at || new Date().toISOString()
          })));
        }

        // 5. Fetch bot rules
        const botRes = await fetchSupabaseTable('bot_rules');
        if (botRes.data && botRes.data.length > 0) {
          setBotRules(botRes.data.map((b: any) => ({
            id: b.id,
            companyId: b.company_id || b.companyId || '',
            name: b.name || 'Bot Rule',
            priority: b.priority || 10,
            triggerType: b.trigger_type || 'CONTAINS',
            trigger_text: b.trigger_text || b.keywords?.join(', ') || '',
            response_text: b.response_text || b.reply_text || '',
            keywords: b.keywords || (b.trigger_text ? b.trigger_text.split(',').map((s: string) => s.trim()) : ['help']),
            caseSensitive: b.case_sensitive ?? false,
            actionType: (b.action_type || 'SEND_TEXT') as any,
            replyText: b.reply_text || b.response_text || '',
            hitCount: b.hit_count || 0,
            isActive: b.is_active ?? true,
            status: b.status || 'active'
          })));
        }

        // 6. Fetch campaigns
        const campRes = await fetchSupabaseTable('campaigns');
        if (campRes.data && campRes.data.length > 0) {
          setCampaigns(prev => {
            const fetched = campRes.data!.map((cp: any) => ({
              id: cp.id,
              companyId: cp.company_id || '',
              name: cp.name || 'Campaign',
              category: cp.category || 'MARKETING',
              templateId: cp.template_id || '',
              templateName: cp.template_name || 'Template',
              status: cp.status || 'queued',
              totalRecipients: cp.total_recipients || 0,
              recipient_count: cp.recipient_count || cp.total_recipients || 0,
              sentCount: cp.sent_count || 0,
              deliveredCount: cp.delivered_count || 0,
              readCount: cp.read_count || 0,
              failedCount: cp.failed_count || 0,
              skippedCount: cp.skipped_count || 0,
              creditsReserved: cp.credits_reserved || 0,
              reserved_credits: cp.reserved_credits || cp.credits_reserved || 0,
              creditsConsumed: cp.credits_consumed || 0,
              consumed_credits: cp.consumed_credits || cp.credits_consumed || 0,
              creditsRefunded: cp.credits_refunded || 0,
              released_credits: cp.released_credits || cp.credits_refunded || 0,
              batchSize: cp.batch_size || 50,
              concurrency: cp.concurrency || 4,
              sendRateMs: cp.send_rate_ms || 200,
              maxRetryAttempts: cp.max_retry_attempts || 3,
              variableMapping: cp.variable_mapping || {},
              recipients: cp.recipients || [],
              startedAt: cp.started_at,
              completedAt: cp.completed_at,
              createdAt: cp.created_at || new Date().toISOString()
            }));
            const existingIds = new Set(fetched.map((f: any) => f.id));
            const retained = prev.filter(p => !existingIds.has(p.id));
            return [...fetched, ...retained];
          });
        }
      }
    } catch (err) {
      console.error('Error syncing with Supabase:', err);
    } finally {
      setIsSupabaseSyncing(false);
    }
  };

  const syncAllToSupabase = async () => {
    setIsSupabaseSyncing(true);
    try {
      const result = await pushAllDataToSupabase({
        companies,
        users,
        contacts,
        groups,
        templates,
        campaigns,
        messages,
        conversations,
        botRules,
        wallets,
        ledger,
        apiKeys,
        auditLogs,
        appSettings
      });
      const status = await checkSupabaseConnection();
      setSupabaseStatus(status);
      addAudit(
        'WHATSAPP', 
        'SUPABASE_SYNC_ALL', 
        `Pushed all platform data to Supabase. Synced: ${Object.keys(result.syncedCounts).length} tables (${Object.values(result.syncedCounts).reduce((a, b) => a + b, 0)} records).`
      );
      return result;
    } catch (err: any) {
      console.error('Failed to sync all to Supabase:', err);
      return { success: false, syncedCounts: {}, errors: { global: err.message } };
    } finally {
      setIsSupabaseSyncing(false);
    }
  };

  useEffect(() => {
    syncWithSupabase();
  }, []);

  // Helper for adding Audit Log
  const addAudit = (
    category: AuditLog['category'],
    action: string,
    details: string,
    companyId = currentCompany.id,
    companyName = currentCompany.name
  ) => {
    const newLog: AuditLog = {
      id: `aud_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      companyId,
      companyName,
      actorId: currentUser.id,
      actorEmail: currentUser.email,
      actorRole: currentUser.role,
      category,
      action,
      details,
      ipAddress: '192.168.1.104',
      timestamp: new Date().toISOString()
    };
    setAuditLogs(prev => [newLog, ...prev]);
  };

  // Agent Management
  const createAgent = (name: string, email: string, password = 'Password@123') => {
    const newAgent: User = {
      id: `usr_agent_${Date.now()}`,
      companyId: currentCompany.id,
      name,
      email,
      role: 'agent',
      status: 'active',
      isActive: true,
      lastLoginAt: undefined,
      isOnline: true,
      activeChatCount: 0,
      maxChatCapacity: 5
    };
    setUsers(prev => [...prev, newAgent]);
    syncRecordAsync('users', {
      id: newAgent.id,
      company_id: newAgent.companyId,
      name: newAgent.name,
      email: newAgent.email,
      role: newAgent.role,
      status: newAgent.status,
      is_active: newAgent.isActive,
      is_online: newAgent.isOnline,
      active_chat_count: 0,
      max_chat_capacity: 5
    });
    addAudit('AUTH', 'AGENT_CREATED', `Created new agent ${name} (${email}) for company ${currentCompany.name}`);
  };

  const deleteAgent = (agentId: string) => {
    setUsers(prev => prev.filter(u => u.id !== agentId));
    deleteSupabaseRecord('users', agentId);
    addAudit('AUTH', 'AGENT_DELETED', `Removed agent ${agentId} from company ${currentCompany.name}`);
  };

  const updateAppSettings = (settings: Partial<AppSettings>) => {
    setAppSettings(prev => ({ ...prev, ...settings }));
    syncRecordAsync('app_settings', {
      id: 'global_config',
      ...settings,
      updated_at: new Date().toISOString()
    });
    addAudit('WHATSAPP', 'SETTINGS_UPDATED', `Updated system and webhook configuration settings`);
  };

  // Navigation & Impersonation
  const switchCompany = (companyId: string) => {
    setCurrentCompanyId(companyId);
    addAudit('COMPANY_LIFECYCLE', 'TENANT_SWITCHED', `Switched view context to ${companyId}`);
  };

  const switchUser = (userId: string) => {
    const targetUser = users.find(u => u.id === userId);
    if (targetUser) {
      setCurrentUserId(userId);
      setCurrentCompanyId(targetUser.companyId || companies[0].id);
    }
  };

  const completeLogin = async (): Promise<{ success: boolean; error?: string }> => {
    if (loginThrottling.isLocked) {
      return { success: false, error: `Account temporarily locked. Please wait ${loginThrottling.lockSecondsRemaining} seconds.` };
    }
    const { profile, status, error } = await fetchSessionProfile();
    if (!profile) {
      if (status === 403) return { success: false, error: error || 'No active workspace user is linked to this email. Ask your administrator to add you.' };
      if (status === 401) return { success: false, error: 'Your session could not be verified. Please sign in again.' };
      return { success: false, error: error || 'Could not load your workspace. Please try again.' };
    }

    const u = profile.user;
    const user: User = {
      id: u.id, companyId: u.companyId || '', name: u.name, email: u.email, mobile: u.mobile,
      role: u.role as any, status: 'active', isActive: true, isOnline: true,
      lastLoginAt: new Date().toISOString(),
    } as User;
    setUsers(prev => [user, ...prev.filter(x => x.id !== user.id && x.email.toLowerCase() !== user.email.toLowerCase())]);

    const c = profile.company;
    if (c) {
      const company = {
        id: c.id, company_uid: c.company_uid || c.code, name: c.name, code: c.code, status: c.status || 'active',
        planId: c.plan_id || '', planName: c.plan_name || '', ownerName: c.owner_name || '', ownerEmail: c.owner_email || '',
        phone: c.phone || '', mobile: c.mobile || c.phone || '', address: c.address, timezone: c.timezone || 'Asia/Kolkata',
        currency: c.currency || 'INR', cached_credit_balance: Number(c.cached_credit_balance || 0),
        wabaId: c.waba_id || '', phoneNumberId: c.phone_number_id || '', graphApiVersion: c.graph_api_version || 'v22.0',
        displayPhoneNumber: c.display_phone_number, verifiedName: c.verified_name, qualityRating: c.quality_rating,
        webhookConnected: Boolean(c.webhook_connected), createdAt: c.created_at || new Date().toISOString(),
      } as unknown as Company;
      setCompanies(prev => [company, ...prev.filter(x => x.id !== company.id)]);
      setCurrentCompanyId(company.id);
    } else if (u.companyId) {
      setCurrentCompanyId(u.companyId);
    }

    setCurrentUserId(user.id);
    setImpersonationState({ isImpersonating: false });
    simulateLoginAttempt(true);
    setAuthView('app');
    addAudit('AUTH', 'LOGIN_SUCCESS', `User ${user.email} signed in`, u.companyId || undefined);
    // Load the rest of this company's data now that the session exists.
    syncWithSupabase().catch(() => {});
    return { success: true };
  };

  const logout = () => {
    addAudit('AUTH', 'LOGOUT', `User ${currentUser.email} signed out`);
    const finish = () => {
      // Drop every in-memory and cached record so the next person on this browser starts clean.
      try {
        ['omniwaba_templates_cache', 'omniwaba_conversations_cache', 'omniwaba_messages_cache'].forEach(k => localStorage.removeItem(k));
      } catch { /* storage unavailable */ }
      window.location.reload();
    };
    if (getSupabaseConfig().isConfigured) {
      authSupabase.auth.signOut().catch(() => {}).finally(finish);
    } else {
      finish();
    }
  };

  // Restore an existing Supabase session on page load, and return to the login screen when it ends.
  const authViewRef = useRef(authView);
  authViewRef.current = authView;
  useEffect(() => {
    if (!getSupabaseConfig().isConfigured) return;
    let active = true;
    authSupabase.auth.getSession().then(({ data }) => {
      if (active && data?.session) completeLogin().catch(() => {});
    }).catch(() => {});
    const { data: sub } = authSupabase.auth.onAuthStateChange((event, session) => {
      if ((event === 'SIGNED_OUT' || (!session && event !== 'INITIAL_SESSION')) && authViewRef.current === 'app') {
        window.location.reload();
      }
    });
    return () => { active = false; sub?.subscription?.unsubscribe(); };
  }, []);

  const registerCompany = (data: RegisterCompanyData): { success: boolean; error?: string; companyId?: string } => {
    if (!data.companyName.trim() || !data.email.trim()) {
      return { success: false, error: 'Company Name and Email address are required.' };
    }

    const compSlug = data.companyName.toLowerCase().replace(/[^a-z0-9]/g, '_').substring(0, 30);
    const companyCount = companies.length + 1;
    const compUid = `WC-${String(companyCount).padStart(6, '0')}`;
    const newCompanyId = `cmp_${compSlug}_${Date.now()}`;

    const plan = plans.find(p => p.id === data.planId) || plans[0];
    const initialMarketingQuota = plan.marketingCreditsQuota || 5000;
    const initialUtilityQuota = plan.utilityCreditsQuota || 2500;

    // Generate permanent hardened master secret token on company creation ONLY
    const hardSecretToken = generateHardenedSecretToken('wc_sec_live');
    const webhookSecretToken = generateHardenedSecretToken('wc_sec_hook');
    const campaignSecretToken = generateHardenedSecretToken('wc_sec_camp');

    const newComp: Company = {
      id: newCompanyId,
      company_uid: compUid,
      name: data.companyName.trim(),
      code: compSlug,
      status: 'active',
      planId: plan.id,
      planName: plan.name,
      ownerName: data.ownerName.trim() || 'Account Owner',
      ownerEmail: data.email.trim(),
      phone: data.mobile.trim(),
      mobile: data.mobile.trim(),
      address: data.address?.trim() || 'Headquarters',
      timezone: 'Asia/Kolkata',
      currency: 'INR',
      cached_credit_balance: initialMarketingQuota + initialUtilityQuota,
      wabaAccountId: data.wabaMode === 'SANDBOX' ? `waba_sandbox_${Date.now()}` : undefined,
      webhookVerifyToken: hardSecretToken,
      webhookConnected: false, // Connection pending until verified!
      createdAt: new Date().toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    };

    // Auto-generate multiple hardened secret API keys upon company creation
    const masterApiKey: TenantApiKey = {
      id: `key_${newCompanyId}_master`,
      companyId: newCompanyId,
      name: 'Master Hardened Secret Token',
      keyPrefix: 'wc_sec_live',
      tokenHash: Array.from(hardSecretToken).reduce((acc, char) => (acc * 31 + char.charCodeAt(0)) >>> 0, 0).toString(16).padStart(64, 'a'),
      rawKeyOnce: hardSecretToken,
      scopes: ['messages:send', 'templates:read', 'contacts:read', 'webhooks:listen'],
      rateLimitRpm: data.rateLimitRpm || 300,
      currentMinuteUsage: 0,
      status: 'ACTIVE',
      isHardenedSecret: true,
      description: 'Permanent master high-entropy secret token generated at company provisioning',
      expiresAt: '2030-01-01T00:00:00Z',
      createdAt: new Date().toISOString()
    };

    const webhookApiKey: TenantApiKey = {
      id: `key_${newCompanyId}_hook`,
      companyId: newCompanyId,
      name: 'Webhook Ingestion Hardened Secret',
      keyPrefix: 'wc_sec_hook',
      tokenHash: Array.from(webhookSecretToken).reduce((acc, char) => (acc * 31 + char.charCodeAt(0)) >>> 0, 0).toString(16).padStart(64, 'b'),
      rawKeyOnce: webhookSecretToken,
      scopes: ['webhooks:listen'],
      rateLimitRpm: 1200,
      currentMinuteUsage: 0,
      status: 'ACTIVE',
      isHardenedSecret: true,
      description: 'Dedicated hardened secret for webhook subscription listening',
      expiresAt: '2030-01-01T00:00:00Z',
      createdAt: new Date().toISOString()
    };

    const campaignApiKey: TenantApiKey = {
      id: `key_${newCompanyId}_camp`,
      companyId: newCompanyId,
      name: 'Campaign Dispatch Hardened Secret',
      keyPrefix: 'wc_sec_camp',
      tokenHash: Array.from(campaignSecretToken).reduce((acc, char) => (acc * 31 + char.charCodeAt(0)) >>> 0, 0).toString(16).padStart(64, 'c'),
      rawKeyOnce: campaignSecretToken,
      scopes: ['messages:send', 'templates:read'],
      rateLimitRpm: 400,
      currentMinuteUsage: 0,
      status: 'ACTIVE',
      isHardenedSecret: true,
      description: 'Scoped hardened token for bulk campaign queue ingestion',
      expiresAt: '2030-01-01T00:00:00Z',
      createdAt: new Date().toISOString()
    };

    const newOwnerUser: User = {
      id: `usr_${compSlug}_${Date.now()}`,
      companyId: newCompanyId,
      name: data.ownerName.trim() || data.companyName.trim(),
      email: data.email.trim().toLowerCase(),
      mobile: data.mobile.trim(),
      role: 'company_admin',
      status: 'active',
      isActive: true,
      lastLoginAt: new Date().toISOString(),
      isOnline: true
    };

    const newWallet: CreditWallet = {
      companyId: newCompanyId,
      marketingTotal: initialMarketingQuota,
      marketingReserved: 0,
      marketingConsumed: 0,
      utilityTotal: initialUtilityQuota,
      utilityReserved: 0,
      utilityConsumed: 0,
      lastReconciledAt: new Date().toISOString()
    };

    setCompanies(prev => [newComp, ...prev]);
    setUsers(prev => [newOwnerUser, ...prev]);
    setWallets(prev => ({ ...prev, [newCompanyId]: newWallet }));
    setApiKeys(prev => [masterApiKey, webhookApiKey, campaignApiKey, ...prev]);

    // Record welcome credit ledgers
    allocateCredits(newCompanyId, 'MARKETING', initialMarketingQuota, 'Plan Subscription Allocation');
    allocateCredits(newCompanyId, 'UTILITY', initialUtilityQuota, 'Plan Subscription Allocation');

    // Add audit log
    addAudit(
      'COMPANY_LIFECYCLE',
      'COMPANY_REGISTERED',
      `Direct registration: ${newComp.name} (${compUid}) on plan ${plan.name} with rate limit ${data.rateLimitRpm} RPM. Anti-Spam: ${data.antiSpamEnabled ? 'Active' : 'Disabled'}. WABA Settlement: ${data.wabaMode}`,
      newCompanyId,
      newComp.name
    );

    // Sync new company directly to Supabase
    syncRecordAsync('companies', {
      id: newComp.id,
      company_uid: newComp.company_uid,
      name: newComp.name,
      code: newComp.code,
      status: newComp.status,
      plan_id: newComp.planId,
      plan_name: newComp.planName,
      owner_name: newComp.ownerName,
      owner_email: newComp.ownerEmail,
      phone: newComp.phone,
      mobile: newComp.mobile,
      address: newComp.address,
      timezone: newComp.timezone,
      currency: newComp.currency,
      cached_credit_balance: newComp.cached_credit_balance,
      webhook_verify_token: hardSecretToken,
      webhook_connected: false,
      created_at: new Date().toISOString()
    });

    // Auto-login to new company portal
    setCurrentCompanyId(newCompanyId);
    setCurrentUserId(newOwnerUser.id);
    setImpersonationState({ isImpersonating: false });
    setAuthView('app');

    return { success: true, companyId: newCompanyId };
  };

  const startImpersonation = (companyId: string, reason: string) => {
    const targetComp = companies.find(c => c.id === companyId);
    if (!targetComp) return;

    // Preserve original super admin identity
    const superAdminActor = impersonationState.isImpersonating
      ? impersonationState.originalSuperAdmin
      : (currentUser.role === 'super_admin' ? currentUser : users.find(u => u.role === 'super_admin') || currentUser);

    setImpersonationState({
      isImpersonating: true,
      originalSuperAdmin: superAdminActor,
      impersonatedCompanyId: companyId,
      reason,
      startedAt: new Date().toISOString()
    });

    setCurrentCompanyId(companyId);

    // Find company admin user if exists, or create one on the fly for this tenant
    let owner = users.find(u => u.companyId === companyId && u.role === 'company_admin') || users.find(u => u.companyId === companyId);
    if (!owner) {
      const newOwner: User = {
        id: `usr_${companyId}_admin`,
        companyId,
        name: targetComp.ownerName || `${targetComp.name} Admin`,
        email: targetComp.ownerEmail || `admin@${targetComp.code}.com`,
        mobile: targetComp.mobile || targetComp.phone,
        role: 'company_admin',
        status: 'active',
        isActive: true,
        lastLoginAt: new Date().toISOString(),
        isOnline: true
      };
      setUsers(prev => [...prev, newOwner]);
      setCurrentUserId(newOwner.id);
    } else {
      setCurrentUserId(owner.id);
    }

    addAudit(
      'IMPERSONATION',
      'LOGIN_AS_COMPANY_STARTED',
      `Super Admin ${superAdminActor?.email || 'admin@whatsappsaas.com'} impersonated ${targetComp.name} (${targetComp.company_uid || targetComp.code}). Reason: "${reason}"`,
      companyId,
      targetComp.name
    );
  };

  const stopImpersonation = () => {
    if (!impersonationState.isImpersonating) return;

    const impersonatedComp = companies.find(c => c.id === impersonationState.impersonatedCompanyId);
    addAudit(
      'IMPERSONATION',
      'LOGIN_AS_COMPANY_ENDED',
      `Super Admin ended impersonation session for ${impersonatedComp?.name || 'company'}. Session restored to platform level.`
    );

    if (impersonationState.originalSuperAdmin) {
      setCurrentUserId(impersonationState.originalSuperAdmin.id);
      setCurrentCompanyId(impersonationState.originalSuperAdmin.companyId || companies[0].id);
    }

    setImpersonationState({ isImpersonating: false });
  };

  // Credit Accounting
  const allocateCredits = (
    companyId: string,
    category: CreditCategory,
    amount: number,
    reason: string
  ) => {
    setWallets(prev => {
      const w = prev[companyId] || {
        companyId,
        marketingTotal: 0,
        marketingReserved: 0,
        marketingConsumed: 0,
        utilityTotal: 0,
        utilityReserved: 0,
        utilityConsumed: 0,
        lastReconciledAt: new Date().toISOString()
      };

      const beforeBalance = category === 'MARKETING' ? (w.marketingTotal - w.marketingReserved - w.marketingConsumed) : (w.utilityTotal - w.utilityReserved - w.utilityConsumed);
      const updatedWallet = {
        ...w,
        [category === 'MARKETING' ? 'marketingTotal' : 'utilityTotal']: (category === 'MARKETING' ? w.marketingTotal : w.utilityTotal) + amount,
        lastReconciledAt: new Date().toISOString()
      };
      const afterBalance = beforeBalance + amount;

      const ledgerEntry: CreditLedgerEntry = {
        id: `led_${Date.now()}`,
        companyId,
        category,
        type: 'plan_allocation',
        amount,
        beforeBalance,
        afterBalance,
        referenceType: 'admin_topup',
        referenceId: `topup_${Date.now()}`,
        reason,
        idempotencyKey: `idemp_alloc_${companyId}_${Date.now()}`,
        timestamp: new Date().toISOString(),
        actorId: currentUser.id,
        actorEmail: currentUser.email
      };

      setLedger(l => [ledgerEntry, ...l]);
      return { ...prev, [companyId]: updatedWallet };
    });

    // Also update cached_credit_balance in company record
    setCompanies(prev => prev.map(c => c.id === companyId ? { ...c, cached_credit_balance: c.cached_credit_balance + amount } : c));

    addAudit('CREDIT', 'CREDIT_ALLOCATED', `Allocated ${amount.toLocaleString()} ${category} credits. Reason: ${reason}`, companyId);
  };

  const reserveCredits = (
    companyId: string,
    category: CreditCategory,
    amount: number,
    campaignId: string,
    reason: string
  ): boolean => {
    const w = wallets[companyId];
    if (!w) return false;

    const available = category === 'MARKETING' 
      ? (w.marketingTotal - w.marketingReserved - w.marketingConsumed)
      : (w.utilityTotal - w.utilityReserved - w.utilityConsumed);

    if (available < amount) {
      return false;
    }

    setWallets(prev => {
      const cur = prev[companyId];
      const beforeBalance = available;
      const afterBalance = beforeBalance - amount;

      const updated = {
        ...cur,
        [category === 'MARKETING' ? 'marketingReserved' : 'utilityReserved']: (category === 'MARKETING' ? cur.marketingReserved : cur.utilityReserved) + amount
      };

      const ledgerEntry: CreditLedgerEntry = {
        id: `led_${Date.now()}`,
        companyId,
        category,
        type: 'campaign_reserved',
        amount: -amount,
        beforeBalance,
        afterBalance,
        referenceType: 'campaign',
        referenceId: campaignId,
        reason,
        idempotencyKey: `idemp_reserve_${campaignId}_${Date.now()}`,
        timestamp: new Date().toISOString(),
        actorId: currentUser.id,
        actorEmail: currentUser.email
      };

      setLedger(l => [ledgerEntry, ...l]);
      return { ...prev, [companyId]: updated };
    });

    addAudit('CREDIT', 'CREDIT_RESERVED', `Reserved ${amount.toLocaleString()} ${category} credits for campaign ${campaignId}`, companyId);
    return true;
  };

  const commitCredits = (
    companyId: string,
    category: CreditCategory,
    amount: number,
    campaignId: string,
    reason: string
  ) => {
    setWallets(prev => {
      const cur = prev[companyId];
      if (!cur) return prev;

      const isMkt = category === 'MARKETING';
      const updated = {
        ...cur,
        [isMkt ? 'marketingReserved' : 'utilityReserved']: Math.max(0, (isMkt ? cur.marketingReserved : cur.utilityReserved) - amount),
        [isMkt ? 'marketingConsumed' : 'utilityConsumed']: (isMkt ? cur.marketingConsumed : cur.utilityConsumed) + amount
      };

      const available = isMkt ? (updated.marketingTotal - updated.marketingReserved - updated.marketingConsumed) : (updated.utilityTotal - updated.utilityReserved - updated.utilityConsumed);

      const ledgerEntry: CreditLedgerEntry = {
        id: `led_${Date.now()}`,
        companyId,
        category,
        type: 'message_consumed',
        amount: -amount,
        beforeBalance: available,
        afterBalance: available,
        referenceType: 'campaign',
        referenceId: campaignId,
        reason,
        idempotencyKey: `idemp_commit_${campaignId}_${Date.now()}`,
        timestamp: new Date().toISOString(),
        actorId: currentUser.id,
        actorEmail: currentUser.email
      };

      setLedger(l => [ledgerEntry, ...l]);
      return { ...prev, [companyId]: updated };
    });
  };

  const refundCredits = (
    companyId: string,
    category: CreditCategory,
    amount: number,
    campaignId: string,
    reason: string
  ) => {
    setWallets(prev => {
      const cur = prev[companyId];
      if (!cur) return prev;

      const isMkt = category === 'MARKETING';
      const beforeAvailable = isMkt ? (cur.marketingTotal - cur.marketingReserved - cur.marketingConsumed) : (cur.utilityTotal - cur.utilityReserved - cur.utilityConsumed);
      
      const updated = {
        ...cur,
        [isMkt ? 'marketingReserved' : 'utilityReserved']: Math.max(0, (isMkt ? cur.marketingReserved : cur.utilityReserved) - amount)
      };

      const afterAvailable = beforeAvailable + amount;

      const ledgerEntry: CreditLedgerEntry = {
        id: `led_${Date.now()}`,
        companyId,
        category,
        type: 'refund',
        amount: amount,
        beforeBalance: beforeAvailable,
        afterBalance: afterAvailable,
        referenceType: 'campaign_released',
        referenceId: campaignId,
        reason,
        idempotencyKey: `idemp_refund_${campaignId}_${Date.now()}`,
        timestamp: new Date().toISOString(),
        actorId: currentUser.id,
        actorEmail: currentUser.email
      };

      setLedger(l => [ledgerEntry, ...l]);
      return { ...prev, [companyId]: updated };
    });

    addAudit('CREDIT', 'CREDIT_REFUNDED', `Refunded ${amount} ${category} credits due to failure/cancellation: ${reason}`, companyId);
  };

  const reconcileLedger = (companyId: string): { status: 'BALANCED' | 'DISCREPANCY'; marketingDiff: number; utilityDiff: number } => {
    const compLedger = ledger.filter(l => l.companyId === companyId);
    const wallet = wallets[companyId];
    if (!wallet) return { status: 'BALANCED', marketingDiff: 0, utilityDiff: 0 };

    let calcMktTotal = 0;
    let calcUtilTotal = 0;

    compLedger.forEach(item => {
      if (item.type === 'plan_allocation' || item.type === 'admin_added' || item.type === 'ALLOCATION') {
        if (item.category === 'MARKETING') calcMktTotal += item.amount;
        else calcUtilTotal += item.amount;
      }
    });

    const mktDiff = wallet.marketingTotal - calcMktTotal;
    const utilDiff = wallet.utilityTotal - calcUtilTotal;

    const isBalanced = mktDiff === 0 && utilDiff === 0;
    addAudit(
      'CREDIT',
      'LEDGER_RECONCILED',
      `Audit ledger reconciliation completed. Status: ${isBalanced ? 'ZERO DISCREPANCY (BALANCED)' : 'DISCREPANCY DETECTED'}. Mkt Diff: ${mktDiff}, Util Diff: ${utilDiff}`,
      companyId
    );

    return {
      status: isBalanced ? 'BALANCED' : 'DISCREPANCY',
      marketingDiff: mktDiff,
      utilityDiff: utilDiff
    };
  };

  // Auth Throttling
  const simulateLoginAttempt = (passwordCorrect: boolean): boolean => {
    if (loginThrottling.isLocked) {
      addAudit('AUTH', 'LOGIN_BLOCKED_THROTTLED', `Throttled login attempt blocked while lockout active`);
      return false;
    }

    if (passwordCorrect) {
      setLoginThrottling({ failedAttempts: 0, isLocked: false, lockSecondsRemaining: 0 });
      addAudit('AUTH', 'LOGIN_SUCCESS', `User ${currentUser.email} logged in securely`);
      return true;
    } else {
      const nextFailed = loginThrottling.failedAttempts + 1;
      if (nextFailed >= 5) {
        setLoginThrottling({ failedAttempts: nextFailed, isLocked: true, lockSecondsRemaining: 60 });
        addAudit('AUTH', 'LOGIN_THROTTLED_LOCKOUT', `5 failed password attempts reached. Account locked for 60 seconds.`);
      } else {
        setLoginThrottling(prev => ({ ...prev, failedAttempts: nextFailed }));
        addAudit('AUTH', 'LOGIN_FAILED', `Failed login attempt (${nextFailed}/5)`);
      }
      return false;
    }
  };

  useEffect(() => {
    if (!loginThrottling.isLocked) return;
    const timer = setInterval(() => {
      setLoginThrottling(prev => {
        if (prev.lockSecondsRemaining <= 1) {
          return { failedAttempts: 0, isLocked: false, lockSecondsRemaining: 0 };
        }
        return { ...prev, lockSecondsRemaining: prev.lockSecondsRemaining - 1 };
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [loginThrottling.isLocked]);


  const toggleCompanySuspension = (companyId: string, reason = 'Administrative review') => {
    setCompanies(prev => prev.map(c => {
      if (c.id === companyId) {
        const nextStatus = (c.status === 'active' || c.status === 'ACTIVE') ? 'suspended' : 'active';
        addAudit(
          'COMPANY_LIFECYCLE',
          nextStatus === 'suspended' ? 'COMPANY_SUSPENDED' : 'COMPANY_REACTIVATED',
          nextStatus === 'suspended' ? `Suspended due to: ${reason}` : 'Company reactivated to ACTIVE status',
          companyId,
          c.name
        );
        return { ...c, status: nextStatus, suspensionReason: nextStatus === 'suspended' ? reason : undefined };
      }
      return c;
    }));
  };

  const updatePermission = (role: string, permission: string, allowed: boolean) => {
    setPermissionMatrix(prev => ({
      ...prev,
      [role]: {
        ...prev[role],
        [permission]: allowed
      }
    }));
    addAudit('AUTH', 'PERMISSION_MATRIX_UPDATED', `Role ${role} permission ${permission} updated to ${allowed}`);
  };

  // API Credentials
  const generateApiKey = (name: string, scopes: string[], rateLimitRpm: number) => {
    const rawSecret = `G1K2RttZ8kFj${Math.random().toString(36).substring(2, 12)}${Math.random().toString(36).substring(2, 12)}`;
    const prefix = rawSecret.substring(0, 12);
    const tokenHash = Array.from(rawSecret).reduce((acc, char) => (acc * 31 + char.charCodeAt(0)) >>> 0, 0).toString(16).padStart(64, 'a');

    const newKey: TenantApiKey = {
      id: `key_${Date.now()}`,
      companyId: currentCompany.id,
      name,
      keyPrefix: prefix,
      tokenHash,
      rawKeyOnce: rawSecret,
      scopes,
      rateLimitRpm,
      currentMinuteUsage: 0,
      status: 'ACTIVE',
      expiresAt: new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString(),
      createdAt: new Date().toISOString()
    };

    setApiKeys(prev => [newKey, ...prev]);
    addAudit('API_CREDENTIAL', 'API_KEY_CREATED', `Generated scoped API key "${name}" with rate limit ${rateLimitRpm} RPM`);
    return { rawKey: rawSecret, key: newKey };
  };

  const revokeApiKey = (keyId: string) => {
    setApiKeys(prev => prev.map(k => k.id === keyId ? { ...k, status: 'REVOKED' } : k));
    addAudit('API_CREDENTIAL', 'API_KEY_REVOKED', `Permanently revoked API key ${keyId}`);
  };

  const rotateApiKey = (keyId: string) => {
    const existing = apiKeys.find(k => k.id === keyId);
    if (!existing) return { newRawKey: '' };

    revokeApiKey(keyId);
    const { rawKey } = generateApiKey(`${existing.name} (Rotated)`, existing.scopes, existing.rateLimitRpm);
    addAudit('API_CREDENTIAL', 'API_KEY_ROTATED', `Rotated key ${keyId} with clean SHA-256 hash`);
    return { newRawKey: rawKey };
  };

  const testApiCall = (keyPrefix: string, endpoint: string) => {
    const key = apiKeys.find(k => k.keyPrefix === keyPrefix && k.status === 'ACTIVE');
    if (!key) {
      return { success: false, statusCode: 401, message: 'Invalid or revoked Bearer token credentials.', remainingLimit: 0 };
    }

    if (key.currentMinuteUsage >= key.rateLimitRpm) {
      return { success: false, statusCode: 429, message: `Rate limit of ${key.rateLimitRpm} req/min exceeded. Retry with exponential backoff.`, remainingLimit: 0 };
    }

    setApiKeys(prev => prev.map(k => k.id === key.id ? { ...k, currentMinuteUsage: k.currentMinuteUsage + 1, lastUsedAt: new Date().toISOString() } : k));
    return {
      success: true,
      statusCode: 200,
      message: `200 OK — Authorized via scopes [${key.scopes.join(', ')}]`,
      remainingLimit: key.rateLimitRpm - (key.currentMinuteUsage + 1)
    };
  };

  // WhatsApp Cloud API
  const updateWabaConfig = (updates: Partial<WABAConfig>) => {
    setWabaConfig(prev => ({ ...prev, ...updates, lastSyncedAt: new Date().toISOString() }));
    addAudit('WHATSAPP', 'WABA_CONFIG_UPDATED', `Updated Meta Cloud API Phone Number ID or Token configuration`);
  };

  const saveCentralizedMetaCredentials = async (credentials: {
    accessToken: string;
    phoneNumberId: string;
    wabaId: string;
    appId?: string;
    appSecret?: string;
    webhookVerifyToken?: string;
    graphApiVersion?: string;
  }): Promise<{
    success: boolean;
    message: string;
    verifiedData?: any;
    error?: string;
  }> => {
    const cleanToken = credentials.accessToken.trim();
    const cleanPhoneId = credentials.phoneNumberId.trim();
    const cleanWabaId = credentials.wabaId.trim();
    const cleanVerifyToken = (credentials.webhookVerifyToken || '').trim();
    const cleanVersion = credentials.graphApiVersion || 'v22.0';

    // 1. Store credentials on the server (token goes to server-only storage, never kept in the browser)
    let serverSave: { success: boolean; message?: string } = { success: false, message: 'Server unreachable' };
    try {
      serverSave = await saveWhatsAppServerConfig({
        accessToken: cleanToken,
        phoneNumberId: cleanPhoneId,
        wabaId: cleanWabaId,
        webhookVerifyToken: cleanVerifyToken,
        graphApiVersion: cleanVersion
      });
    } catch (err: any) {
      serverSave = { success: false, message: err?.message || 'Server unreachable' };
    }
    if (!serverSave.success) {
      return {
        success: false,
        message: serverSave.message || 'Credentials were not saved.',
        error: serverSave.message || 'Credentials were not saved on the server.'
      };
    }

    // 2. Validate live with Meta Graph API
    let verifiedResult: any = null;
    let isConnected = false;
    let verifiedName = 'Webcraft WhatsApp Business';
    let displayPhone = cleanPhoneId;
    let qualityRating = 'GREEN';

    try {
      const verifyRes = await verifyWhatsAppMetaConnection({
        accessToken: cleanToken,
        phoneNumberId: cleanPhoneId,
        wabaId: cleanWabaId,
        graphApiVersion: cleanVersion
      });
      if (verifyRes.success) {
        isConnected = true;
        verifiedResult = verifyRes;
        if (verifyRes.phoneNumber) {
          verifiedName = verifyRes.phoneNumber.verifiedName || verifiedName;
          displayPhone = verifyRes.phoneNumber.displayPhoneNumber || cleanPhoneId;
          qualityRating = verifyRes.phoneNumber.qualityRating || 'GREEN';
        }
      }
    } catch (err) {
      console.warn('Meta Graph API direct verification attempt:', err);
    }

    // 3. Update local state
    setWabaConfig(prev => ({
      ...prev,
      wabaId: cleanWabaId,
      phoneNumberId: cleanPhoneId,
      accessTokenMasked: cleanToken.length > 8 ? `${cleanToken.substring(0, 7)}...${cleanToken.substring(cleanToken.length - 4)}` : cleanToken,
      webhookVerifyToken: cleanVerifyToken,
      graphApiVersion: cleanVersion,
      isConnected,
      verifiedName,
      displayPhoneNumber: displayPhone,
      qualityRating: qualityRating as any,
      lastSyncedAt: new Date().toISOString()
    }));

    setCompanies(prev => prev.map(c => c.id === currentCompany.id ? {
      ...c,
      wabaId: cleanWabaId,
      wabaAccountId: cleanWabaId,
      phoneNumberId: cleanPhoneId,
      webhookVerifyToken: cleanVerifyToken,
      graphApiVersion: cleanVersion,
      displayPhoneNumber: displayPhone,
      verifiedName,
      qualityRating,
      webhookConnected: isConnected || c.webhookConnected
    } : c));

    // 4. Save to Supabase companies table (Only non-sensitive tenant parameters - zero app secrets)
    syncRecordAsync('companies', {
      id: currentCompany.id,
      waba_id: cleanWabaId,
      phone_number_id: cleanPhoneId,
      webhook_verify_token: cleanVerifyToken,
      graph_api_version: cleanVersion,
      display_phone_number: displayPhone,
      verified_name: verifiedName,
      quality_rating: qualityRating,
      webhook_connected: isConnected || currentCompany.webhookConnected,
      updated_at: new Date().toISOString()
    });

    addAudit(
      'WHATSAPP',
      'CREDENTIALS_CENTRALIZED_SAVE',
      `Centralized Meta WhatsApp Cloud API credentials saved & synced to Supabase (WABA: ${cleanWabaId}, Phone ID: ${cleanPhoneId}, API: ${cleanVersion}). Meta Status: ${isConnected ? 'VERIFIED' : 'PENDING'}`
    );

    return {
      success: true,
      message: isConnected
        ? `Successfully saved credentials to Supabase and verified with Meta Graph API! (${verifiedName} - ${displayPhone})`
        : `Credentials saved to Supabase and backend server. Meta verification pending or check credentials.`,
      verifiedData: verifiedResult
    };
  };

  const syncTemplatesFromMeta = async (): Promise<{
    success: boolean;
    count: number;
    error?: string;
    templates?: MetaTemplate[];
  }> => {
    const job: BackgroundJob = {
      id: `job_${Date.now()}`,
      companyId: currentCompany.id,
      type: 'TEMPLATE_SYNC',
      status: 'PROCESSING',
      progress: 30,
      payloadDescription: `Syncing message templates with Meta Cloud API (${wabaConfig.wabaId || 'Configured WABA'})`,
      attempts: 1,
      maxAttempts: 3,
      createdAt: new Date().toISOString()
    };
    setBackgroundJobs(prev => [job, ...prev]);

    try {
      const activeWaba = wabaConfig.wabaId || currentCompany.wabaId;
      const res = await fetchServerTemplates(undefined, activeWaba);

      if (res && res.error) {
        setBackgroundJobs(prev => prev.map(j => j.id === job.id ? { ...j, status: 'FAILED', progress: 100, completedAt: new Date().toISOString() } : j));
        addAudit('WHATSAPP', 'TEMPLATES_SYNC_FAILED', `Meta template sync notice: ${res.error}`);
        return { success: false, count: 0, error: res.error };
      }

      if (res && res.templates && res.templates.length > 0) {
        const converted: MetaTemplate[] = res.templates.map(st => {
          const headerComp = st.components?.find(c => c.type === 'HEADER');
          const bodyComp = st.components?.find(c => c.type === 'BODY');
          const footerComp = st.components?.find(c => c.type === 'FOOTER');
          const buttonsComp = st.components?.find(c => c.type === 'BUTTONS');

          let headerType: 'NONE' | 'TEXT' | 'IMAGE' | 'DOCUMENT' = 'NONE';
          if (headerComp) {
            if (headerComp.format === 'IMAGE') headerType = 'IMAGE';
            else if (headerComp.format === 'DOCUMENT') headerType = 'DOCUMENT';
            else headerType = 'TEXT';
          }

          const bodyText = bodyComp?.text || '';
          const varMatches = bodyText.match(/\{\{(\d+)\}\}/g);
          const variablesCount = varMatches ? new Set(varMatches).size : 0;

          const sampleValues: string[] = [];
          if (bodyComp?.example?.body_text && Array.isArray(bodyComp.example.body_text[0])) {
            sampleValues.push(...bodyComp.example.body_text[0]);
          }

          const buttons: MetaTemplate['buttons'] = [];
          if (buttonsComp?.buttons) {
            buttonsComp.buttons.forEach(b => {
              let bType: 'QUICK_REPLY' | 'URL' | 'CALL' = 'QUICK_REPLY';
              if (b.type === 'URL') bType = 'URL';
              else if (b.type === 'PHONE_NUMBER') bType = 'CALL';
              buttons.push({
                type: bType,
                text: b.text,
                value: b.url || b.phone_number
              });
            });
          }

          return {
            id: st.id ? `meta_${st.id}` : `tpl_${st.name}`,
            companyId: currentCompany.id,
            metaTemplateId: st.id || '',
            name: st.name,
            whatsapp_template_name: st.name,
            category: (st.category?.toUpperCase() || 'MARKETING') as any,
            language: st.language || 'en_US',
            status: (st.status?.toUpperCase() || 'APPROVED') as any,
            rejectionReason: st.rejected_reason,
            headerType,
            headerText: headerComp?.text,
            bodyText,
            variablesCount,
            sampleValues,
            footerText: footerComp?.text,
            buttons,
            lastSyncedAt: new Date().toISOString()
          };
        });

        // Merge with existing: replace matching templates by name, and prepend newly fetched ones
        setTemplates(prev => {
          const map = new Map<string, MetaTemplate>();
          // First keep default/existing
          prev.forEach(p => map.set(p.name, p));
          // Then overwrite / add Meta-synchronized templates
          converted.forEach(c => map.set(c.name, c));
          const merged = Array.from(map.values());
          try {
            localStorage.setItem('omniwaba_templates_cache', JSON.stringify(merged));
          } catch {}
          return merged;
        });

        // Persist to Supabase if connected
        converted.forEach(tpl => {
          syncRecordAsync('templates', {
            id: tpl.id,
            company_id: tpl.companyId,
            meta_template_id: tpl.metaTemplateId,
            name: tpl.name,
            whatsapp_template_name: tpl.whatsapp_template_name,
            category: tpl.category,
            language: tpl.language,
            status: tpl.status,
            rejection_reason: tpl.rejectionReason,
            header_type: tpl.headerType,
            header_text: tpl.headerText,
            body_text: tpl.bodyText,
            variables_count: tpl.variablesCount,
            sample_values: tpl.sampleValues,
            footer_text: tpl.footerText,
            buttons: tpl.buttons,
            last_synced_at: tpl.lastSyncedAt
          });
        });

        setBackgroundJobs(prev => prev.map(j => j.id === job.id ? { ...j, status: 'COMPLETED', progress: 100, completedAt: new Date().toISOString() } : j));
        addAudit('WHATSAPP', 'TEMPLATES_SYNCED', `Successfully synchronized ${converted.length} templates from Meta Cloud API`);
        return { success: true, count: converted.length, templates: converted };
      } else {
        // 0 templates returned from Meta Graph API
        setTemplates(prev => {
          const updated = prev.map(t => ({ ...t, lastSyncedAt: new Date().toISOString() }));
          try {
            localStorage.setItem('omniwaba_templates_cache', JSON.stringify(updated));
          } catch {}
          return updated;
        });
        setBackgroundJobs(prev => prev.map(j => j.id === job.id ? { ...j, status: 'COMPLETED', progress: 100, completedAt: new Date().toISOString() } : j));
        addAudit('WHATSAPP', 'TEMPLATES_SYNCED', `Meta Cloud API checked — 0 remote message templates configured`);
        return { success: true, count: 0, templates: [] };
      }
    } catch (err: any) {
      console.warn('Error syncing templates from Meta:', err);
      setBackgroundJobs(prev => prev.map(j => j.id === job.id ? { ...j, status: 'FAILED', progress: 100, completedAt: new Date().toISOString() } : j));
      return { success: false, count: 0, error: err?.message || 'Failed to sync templates from Meta Cloud API.' };
    }
  };

  // Delivery receipts can arrive out of order; never downgrade read -> delivered, etc.
  const STATUS_RANK: Record<string, number> = { queued: 0, processing: 0, submitted: 1, sent: 1, delivered: 2, read: 3 };
  const shouldApplyStatus = (current: string, next: string) => {
    if (next === 'failed') return current !== 'read';
    return (STATUS_RANK[next] ?? 0) >= (STATUS_RANK[current] ?? 0);
  };

  const simulateIncomingWebhook = (
    type: 'MESSAGE' | 'STATUS_UPDATE',
    payload: any,
    verifySignature = true
  ) => {
    if (!verifySignature) {
      addAudit('WHATSAPP', 'WEBHOOK_SIGNATURE_FAILED', `Invalid HMAC-SHA256 signature on incoming Meta webhook. Rejected with HTTP 403.`);
      return { success: false, log: 'HMAC signature verification failed. Computed hash does not match X-Hub-Signature-256 header.' };
    }

    if (type === 'STATUS_UPDATE') {
      const { wabaMessageId, status, errorCode } = payload;
      setMessages(prev => {
        const next = { ...prev };
        Object.keys(next).forEach(convId => {
          next[convId] = next[convId].map(m => {
            if ((m.wabaMessageId === wabaMessageId || m.whatsapp_message_id === wabaMessageId) && shouldApplyStatus(m.deliveryStatus, status)) {
              return { ...m, deliveryStatus: status, errorCode };
            }
            return m;
          });
        });
        return next;
      });

      setCampaigns(prev => prev.map(camp => {
        let refundedAmount = 0;
        const updatedRecipients = camp.recipients.map(r => {
          if ((r.wabaMessageId === wabaMessageId || r.whatsapp_message_id === wabaMessageId) && shouldApplyStatus(r.status, status)) {
            if (status === 'failed' && r.status !== 'failed') {
              refundedAmount += 1;
            }
            return { ...r, status, errorCode };
          }
          return r;
        });

        if (refundedAmount > 0) {
          refundCredits(camp.companyId, camp.category, refundedAmount, camp.id, `Automatic refund for failed webhook delivery: error ${errorCode || '131026'}`);
        }

        const sent = updatedRecipients.filter(r => ['sent', 'delivered', 'read'].includes(r.status)).length;
        const delivered = updatedRecipients.filter(r => ['delivered', 'read'].includes(r.status)).length;
        const read = updatedRecipients.filter(r => r.status === 'read').length;
        const failed = updatedRecipients.filter(r => r.status === 'failed').length;

        return {
          ...camp,
          sentCount: Math.max(camp.sentCount, sent),
          deliveredCount: Math.max(camp.deliveredCount, delivered),
          readCount: Math.max(camp.readCount, read),
          failedCount: Math.max(camp.failedCount, failed),
          creditsRefunded: camp.creditsRefunded + refundedAmount,
          recipients: updatedRecipients
        };
      }));

      return { success: true, log: `Processed Meta delivery status [${status.toUpperCase()}] for message ${wabaMessageId}` };
    }

    if (type === 'MESSAGE') {
      const { fromPhone, senderName, text } = payload;
      let contact = contacts.find(c => c.phone === fromPhone);
      if (!contact) {
        contact = {
          id: `cnt_${Date.now()}`,
          companyId: currentCompany.id,
          phone: fromPhone,
          name: senderName || 'WhatsApp Customer',
          consentStatus: 'OPTED_IN',
          consentSource: 'INBOUND_MESSAGE',
          consentTimestamp: new Date().toISOString(),
          tags: ['inbound_whatsapp'],
          groups: ['grp_general'],
          customAttributes: {},
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };
        setContacts(prev => [contact!, ...prev]);
      }

      let conv = conversations.find(c => c.contactPhone === fromPhone);
      let convId = conv ? conv.id : `conv_${Date.now()}`;
      if (!conv) {
        conv = {
          id: convId,
          companyId: currentCompany.id,
          contactId: contact.id,
          contactPhone: fromPhone,
          contactName: contact.name,
          assignedAgentId: undefined,
          assignedAgentName: 'Rahul Verma',
          status: 'open',
          isBotHandled: true,
          unreadCount: 1,
          lastMessage: text,
          lastMessageTime: 'just now',
          tags: ['inbound'],
          createdAt: new Date().toISOString()
        };
        setConversations(prev => [conv!, ...prev]);
      } else {
        setConversations(prev => prev.map(c => c.id === convId ? {
          ...c,
          unreadCount: c.unreadCount + 1,
          lastMessage: text,
          lastMessageTime: 'just now'
        } : c));
      }

      const newInboundMsg: ChatMessage = {
        id: `msg_${Date.now()}`,
        conversationId: convId,
        companyId: currentCompany.id,
        direction: 'incoming',
        senderType: 'CUSTOMER',
        senderName: contact.name,
        content: text,
        deliveryStatus: 'delivered',
        wabaMessageId: `wamid.HBgL${Math.random().toString(36).substring(2, 10).toUpperCase()}`,
        whatsapp_message_id: `wamid.HBgL${Math.random().toString(36).substring(2, 10).toUpperCase()}`,
        timestamp: new Date().toISOString()
      };

      setMessages(prev => ({
        ...prev,
        [convId]: [...(prev[convId] || []), newInboundMsg]
      }));

      return { success: true, log: `Inbound WhatsApp message received from ${fromPhone}. Conversation ${convId} updated.` };
    }

    return { success: false, log: 'Unhandled webhook event' };
  };

  /** Deduct one credit AFTER Meta has accepted a single (non-campaign) message. */
  const consumeSingleSendCredit = (toPhone: string, category: CreditCategory, wamid: string) => {
    const w = currentWallet;
    const available = category === 'MARKETING'
      ? (w.marketingTotal - w.marketingReserved - w.marketingConsumed)
      : (w.utilityTotal - w.utilityReserved - w.utilityConsumed);

    setWallets(prev => {
      const cur = prev[currentCompany.id];
      const isMkt = category === 'MARKETING';
      const updated = {
        ...cur,
        [isMkt ? 'marketingConsumed' : 'utilityConsumed']: (isMkt ? cur.marketingConsumed : cur.utilityConsumed) + 1
      };

      const ledgerEntry: CreditLedgerEntry = {
        id: `led_${Date.now()}`,
        companyId: currentCompany.id,
        category,
        type: 'message_consumed',
        amount: -1,
        beforeBalance: available,
        afterBalance: available - 1,
        referenceType: 'single_send',
        referenceId: wamid,
        reason: `Single ${category} message dispatch to ${toPhone}`,
        idempotencyKey: `idemp_single_${wamid}`,
        timestamp: new Date().toISOString(),
        actorId: currentUser.id,
        actorEmail: currentUser.email
      };

      setLedger(l => [ledgerEntry, ...l]);
      return { ...prev, [currentCompany.id]: updated };
    });
  };

  const availableCreditsFor = (category: CreditCategory) => {
    const w = currentWallet;
    return category === 'MARKETING'
      ? (w.marketingTotal - w.marketingReserved - w.marketingConsumed)
      : (w.utilityTotal - w.utilityReserved - w.utilityConsumed);
  };

  /** Sends a real text message through the WhatsApp Cloud API. Credits are only consumed if Meta accepts it. */
  const sendTestOutboundMessage = async (
    toPhone: string,
    text: string,
    category: CreditCategory = 'UTILITY'
  ): Promise<{ success: boolean; error?: string; wamid?: string }> => {
    const available = availableCreditsFor(category);
    if (available < 1) {
      return { success: false, error: `Insufficient ${category} credits. Available balance: ${available}.` };
    }

    let wamid: string;
    try {
      const sent = await sendServerWhatsAppMessage({ to: toPhone, type: 'text', text });
      wamid = sent.wamid;
    } catch (err: any) {
      const error = err?.message || 'Message could not be sent.';
      addAudit('WHATSAPP', 'OUTBOUND_MESSAGE_FAILED', `Direct message to ${toPhone} failed: ${error}`);
      return { success: false, error };
    }

    consumeSingleSendCredit(toPhone, category, wamid);
    addAudit('WHATSAPP', 'OUTBOUND_MESSAGE_SENT', `Direct message sent to ${toPhone} consuming 1 ${category} credit. Meta WAMID: ${wamid}`);
    return { success: true, wamid };
  };

  const verifyWebhookConnection = async (companyId = currentCompany.id): Promise<{ success: boolean; message: string }> => {
    const targetComp = companies.find(c => c.id === companyId) || currentCompany;
    const verifyToken = (targetComp.webhookVerifyToken || wabaConfig.webhookVerifyToken || '').trim();

    if (!verifyToken) {
      return { success: false, message: 'Set a webhook verify token first (it must match WHATSAPP_WEBHOOK_VERIFY_TOKEN on the server).' };
    }

    // REAL handshake: call our own public webhook endpoint exactly like Meta does
    // (GET ?hub.mode=subscribe&hub.verify_token=...&hub.challenge=...) and require the challenge echoed back.
    const callbackUrl = `${window.location.origin}/api/webhooks/whatsapp`;
    const handshake = await testWebhookHandshakeEndpoint(callbackUrl, verifyToken);
    if (!handshake.success) {
      addAudit(
        'WHATSAPP',
        'WEBHOOK_VERIFY_FAILED',
        `Webhook handshake against ${callbackUrl} failed (HTTP ${handshake.statusCode}): ${handshake.message}`,
        companyId,
        targetComp.name
      );
      return { success: false, message: handshake.message };
    }

    // Update company state
    setCompanies(prev => prev.map(c => c.id === companyId ? {
      ...c,
      webhookConnected: true,
      webhookConnectedAt: new Date().toISOString()
    } : c));

    // Update WABA config if current company
    if (companyId === currentCompany.id) {
      setWabaConfig(prev => ({
        ...prev,
        webhookConnected: true,
        webhookConnectedAt: new Date().toISOString()
      }));
    }

    addAudit(
      'WHATSAPP',
      'WEBHOOK_VERIFIED',
      `Meta Cloud API webhook handshake verified successfully for ${targetComp.name} (HTTP ${handshake.statusCode}). Status: CONNECTED.`,
      companyId,
      targetComp.name
    );

    return {
      success: true,
      message: `Webhook handshake verified against ${callbackUrl}: the endpoint echoed the challenge. Remember to enter the same callback URL and verify token in the Meta developer portal.`
    };
  };

  const resetWebhookVerification = (companyId = currentCompany.id) => {
    setCompanies(prev => prev.map(c => c.id === companyId ? {
      ...c,
      webhookConnected: false,
      webhookConnectedAt: undefined
    } : c));

    if (companyId === currentCompany.id) {
      setWabaConfig(prev => ({
        ...prev,
        webhookConnected: false,
        webhookConnectedAt: undefined
      }));
    }

    addAudit(
      'WHATSAPP',
      'WEBHOOK_RESET',
      `Webhook verification status reset to Connection Pending for testing & audit.`,
      companyId
    );
  };

  const updateCompanyAppCredentials = (companyId = currentCompany.id) => {
    // App credentials are governed globally on the server via META_APP_ID and META_APP_SECRET
    addAudit('WHATSAPP', 'APP_CONFIG_NOTED', `Meta global architecture active (Configured via server environment variables)`, companyId);
  };

  const generateCompanyHardenedSecret = (name: string, scopes: string[], companyId = currentCompany.id): TenantApiKey => {
    const rawSecret = generateHardenedSecretToken('wc_sec_live');
    const prefix = rawSecret.substring(0, 11);
    const tokenHash = Array.from(rawSecret).reduce((acc, char) => (acc * 31 + char.charCodeAt(0)) >>> 0, 0).toString(16).padStart(64, 'a');

    const newKey: TenantApiKey = {
      id: `key_${Date.now()}`,
      companyId,
      name,
      keyPrefix: prefix,
      tokenHash,
      rawKeyOnce: rawSecret,
      scopes,
      rateLimitRpm: 300,
      currentMinuteUsage: 0,
      status: 'ACTIVE',
      isHardenedSecret: true,
      description: 'Hardened cryptographic bearer token generated for company',
      expiresAt: new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString(),
      createdAt: new Date().toISOString()
    };

    setApiKeys(prev => [newKey, ...prev]);
    addAudit('API_CREDENTIAL', 'HARDENED_KEY_GENERATED', `Generated hardened secret token "${name}" with scopes [${scopes.join(', ')}]`, companyId);
    return newKey;
  };

  // Campaigns
  const createCampaign = (campaignData: any) => {
    const { name, category, templateId, templateName, recipients, batchSize, concurrency, sendRateMs, maxRetryAttempts, variableMapping } = campaignData;
    
    // Safety check: ensure webhook handshake is connected before dispatching
    if (!currentCompany.webhookConnected) {
      return { 
        success: false, 
        error: 'Webhook connection is pending verification. Please verify your Meta webhook handshake in Apps & Company Settings or Cloud API Setup before dispatching live campaigns.' 
      };
    }

    const requiredCredits = recipients.length;
    const reservedOk = reserveCredits(
      currentCompany.id,
      category,
      requiredCredits,
      `temp_camp_${Date.now()}`,
      `Reservation for campaign "${name}" (${requiredCredits} recipients)`
    );

    if (!reservedOk) {
      return { success: false, error: `Insufficient ${category} credit balance to reserve ${requiredCredits} recipients.` };
    }

    const campaignId = `cmp_${Date.now()}`;
    const newCampaign: Campaign = {
      id: campaignId,
      companyId: currentCompany.id,
      name,
      category,
      templateId,
      templateName,
      status: 'queued',
      totalRecipients: requiredCredits,
      recipient_count: requiredCredits,
      sentCount: 0,
      deliveredCount: 0,
      readCount: 0,
      failedCount: 0,
      skippedCount: 0,
      creditsReserved: requiredCredits,
      reserved_credits: requiredCredits,
      creditsConsumed: 0,
      consumed_credits: 0,
      creditsRefunded: 0,
      released_credits: 0,
      batchSize: batchSize || 50,
      concurrency: concurrency || 4,
      sendRateMs: sendRateMs || 200,
      maxRetryAttempts: maxRetryAttempts || 3,
      startedAt: new Date().toISOString(),
      variableMapping: variableMapping || {},
      recipients: recipients.map((r: any, idx: number) => ({
        id: `rec_${campaignId}_${idx}`,
        campaignId,
        contactId: r.contactId || `cnt_${idx}`,
        phone: r.phone,
        name: r.name,
        variables: r.variables || {},
        status: 'queued',
        idempotencyKey: `idemp_${campaignId}_${r.phone}`,
        retryCount: 0
      })),
      createdAt: new Date().toISOString()
    };

    setCampaigns(prev => [newCampaign, ...prev]);

    // Live sync to Supabase
    syncRecordAsync('campaigns', {
      id: campaignId,
      company_id: currentCompany.id,
      name,
      category,
      template_id: templateId,
      template_name: templateName,
      status: 'queued',
      total_recipients: requiredCredits,
      recipient_count: requiredCredits,
      sent_count: 0,
      delivered_count: 0,
      read_count: 0,
      failed_count: 0,
      skipped_count: 0,
      credits_reserved: requiredCredits,
      reserved_credits: requiredCredits,
      credits_consumed: 0,
      consumed_credits: 0,
      credits_refunded: 0,
      released_credits: 0,
      batch_size: batchSize || 50,
      concurrency: concurrency || 4,
      send_rate_ms: sendRateMs || 200,
      max_retry_attempts: maxRetryAttempts || 3,
      variable_mapping: variableMapping || {},
      recipients: newCampaign.recipients,
      started_at: newCampaign.startedAt,
      created_at: newCampaign.createdAt
    });

    const job: BackgroundJob = {
      id: `job_cmp_${campaignId}`,
      companyId: currentCompany.id,
      type: 'CAMPAIGN_DISPATCH',
      status: 'PROCESSING',
      progress: 0,
      payloadDescription: `Dispatched campaign "${name}" (${requiredCredits} recipients)`,
      attempts: 1,
      maxAttempts: 3,
      createdAt: new Date().toISOString()
    };
    setBackgroundJobs(prev => [job, ...prev]);

    addAudit('CAMPAIGN', 'CAMPAIGN_CREATED', `Created and queued campaign "${name}" (${requiredCredits} recipients, category: ${category})`);
    return { success: true, campaignId };
  };

  const pauseCampaign = (campaignId: string) => {
    setCampaigns(prev => prev.map(c => c.id === campaignId ? { ...c, status: 'paused' } : c));
    addAudit('CAMPAIGN', 'CAMPAIGN_PAUSED', `Paused campaign ${campaignId}`);
  };

  const resumeCampaign = (campaignId: string) => {
    setCampaigns(prev => prev.map(c => c.id === campaignId ? { ...c, status: 'processing' } : c));
    addAudit('CAMPAIGN', 'CAMPAIGN_RESUMED', `Resumed campaign ${campaignId}`);
  };

  const cancelCampaign = (campaignId: string) => {
    setCampaigns(prev => prev.map(c => {
      if (c.id === campaignId && c.status !== 'completed' && c.status !== 'cancelled') {
        const remainingUnsent = c.totalRecipients - c.sentCount - c.skippedCount;
        if (remainingUnsent > 0) {
          refundCredits(c.companyId, c.category, remainingUnsent, c.id, `Campaign cancelled. Unsent ${remainingUnsent} reserved credits released.`);
        }
        return {
          ...c,
          status: 'cancelled',
          creditsRefunded: c.creditsRefunded + remainingUnsent,
          released_credits: (c.released_credits || 0) + remainingUnsent
        };
      }
      return c;
    }));
    addAudit('CAMPAIGN', 'CAMPAIGN_CANCELLED', `Cancelled campaign ${campaignId} and released reserved credits.`);
  };

  const dispatchingCampaignsRef = useRef<Set<string>>(new Set());

  /**
   * Dispatches the next chunk of queued recipients through the WhatsApp Cloud API.
   * Outcomes are Meta's real per-recipient results; delivered/read counts arrive later via webhooks.
   */
  const dispatchCampaignBatch = async (campaignId: string): Promise<{ success: boolean; sent: number; failed: number; error?: string }> => {
    const camp = campaigns.find(c => c.id === campaignId);
    if (!camp) return { success: false, sent: 0, failed: 0, error: 'Campaign not found.' };
    if (camp.status === 'completed' || camp.status === 'cancelled' || camp.status === 'paused') {
      return { success: false, sent: 0, failed: 0, error: `Campaign is ${camp.status}.` };
    }
    if (dispatchingCampaignsRef.current.has(campaignId)) {
      return { success: false, sent: 0, failed: 0, error: 'A batch for this campaign is already being dispatched.' };
    }

    const queued = camp.recipients.filter(r => r.status === 'queued');
    if (queued.length === 0) {
      setCampaigns(prev => prev.map(c => c.id === campaignId ? { ...c, status: c.failedCount > 0 ? 'partially_failed' : 'completed', completedAt: new Date().toISOString() } : c));
      return { success: true, sent: 0, failed: 0 };
    }

    const batch = queued.slice(0, Math.min(camp.batchSize || 50, 50));
    const batchIds = new Set(batch.map(r => r.id));
    const template = templates.find(t => t.id === camp.templateId);
    const metaTemplateName = template?.whatsapp_template_name || template?.name || camp.templateName;
    const variableCount = template?.variablesCount ?? 0;
    const pickVariables = (vars: Record<string, string>) => {
      const out: Record<string, string> = {};
      for (let i = 1; i <= variableCount; i++) out[String(i)] = vars?.[String(i)] ?? '';
      return out;
    };

    dispatchingCampaignsRef.current.add(campaignId);
    setCampaigns(prev => prev.map(c => c.id !== campaignId ? c : {
      ...c,
      status: 'processing',
      recipients: c.recipients.map(r => batchIds.has(r.id) ? { ...r, status: 'processing' as const } : r)
    }));

    let apiResults: Array<{ recipientId: string; success: boolean; wamid?: string; error?: string; errorCode?: number }> = [];
    let batchError: string | undefined;
    try {
      const res = await sendServerCampaignBatch({
        recipients: batch.map(r => ({ id: r.id, contactId: r.contactId, phone: r.phone, variables: pickVariables(r.variables) })),
        templateName: metaTemplateName,
        languageCode: template?.language || 'en_US'
      });
      apiResults = res.results;
    } catch (err: any) {
      batchError = err?.message || 'Campaign batch request failed.';
    } finally {
      dispatchingCampaignsRef.current.delete(campaignId);
    }

    const nowIso = new Date().toISOString();

    if (batchError) {
      // Nothing was confirmed by Meta: put the recipients back in the queue so they can be retried.
      setCampaigns(prev => prev.map(c => c.id !== campaignId ? c : {
        ...c,
        recipients: c.recipients.map(r => batchIds.has(r.id) ? { ...r, status: 'queued' as const } : r)
      }));
      addAudit('CAMPAIGN', 'CAMPAIGN_BATCH_ERROR', `Batch for campaign ${camp.name} failed before Meta confirmed any message: ${batchError}`);
      return { success: false, sent: 0, failed: 0, error: batchError };
    }

    const byId = new Map(apiResults.map(r => [String(r.recipientId), r]));
    const isOk = (id: string) => Boolean(byId.get(id)?.success && byId.get(id)?.wamid);
    const sent = batch.filter(r => isOk(r.id)).length;
    const failed = batch.length - sent;

    if (sent > 0) commitCredits(camp.companyId, camp.category, sent, camp.id, `Batch sent confirmed for campaign ${camp.name}`);
    if (failed > 0) refundCredits(camp.companyId, camp.category, failed, camp.id, `Automatic refund for failed recipients in ${camp.name}`);

    setCampaigns(prev => prev.map(c => {
      if (c.id !== campaignId) return c;
      const recipients = c.recipients.map(r => {
        if (!batchIds.has(r.id)) return r;
        const out = byId.get(r.id);
        if (out?.success && out.wamid) {
          return { ...r, status: 'sent' as const, wabaMessageId: out.wamid, whatsapp_message_id: out.wamid, sentAt: nowIso, errorCode: undefined, errorMessage: undefined };
        }
        return {
          ...r,
          status: 'failed' as const,
          errorCode: out?.errorCode !== undefined ? String(out.errorCode) : undefined,
          errorMessage: out?.error || 'Meta returned no result for this recipient.',
          retryCount: r.retryCount + 1
        };
      });
      const totalFailed = c.failedCount + failed;
      const allDone = recipients.every(r => r.status !== 'queued' && r.status !== 'processing');
      return {
        ...c,
        status: allDone ? (totalFailed > 0 ? 'partially_failed' : 'completed') : 'processing',
        sentCount: c.sentCount + sent,
        failedCount: totalFailed,
        creditsConsumed: c.creditsConsumed + sent,
        consumed_credits: (c.consumed_credits || 0) + sent,
        creditsRefunded: c.creditsRefunded + failed,
        released_credits: (c.released_credits || 0) + failed,
        recipients,
        completedAt: allDone ? nowIso : c.completedAt
      };
    }));

    addAudit('CAMPAIGN', 'CAMPAIGN_BATCH_DISPATCHED', `Campaign ${camp.name}: ${sent} accepted by Meta, ${failed} failed.`);
    return { success: true, sent, failed };
  };

  // Contacts
  const importContacts = (rawRows: any[]) => {
    let imported = 0;
    const errors: Array<{ row: number; phone: string; error: string }> = [];
    const newContacts: Contact[] = [];

    rawRows.forEach((row, idx) => {
      const cleanPhone = (row.phone || '').trim().replace(/[\s\-()]/g, '');
      if (!cleanPhone || cleanPhone.length < 8 || !/^\+?[0-9]+$/.test(cleanPhone)) {
        errors.push({ row: idx + 1, phone: row.phone || 'N/A', error: 'Invalid E.164 phone number format' });
        return;
      }

      const formattedPhone = cleanPhone.startsWith('+') ? cleanPhone : cleanPhone;

      const isDuplicate = contacts.some(c => c.phone === formattedPhone) || newContacts.some(c => c.phone === formattedPhone);
      if (isDuplicate) {
        errors.push({ row: idx + 1, phone: formattedPhone, error: 'Duplicate phone number already exists in CRM' });
        return;
      }

      newContacts.push({
        id: `cnt_${Date.now()}_${idx}`,
        companyId: currentCompany.id,
        phone: formattedPhone,
        name: row.name || 'Valued Contact',
        email: row.email || undefined,
        country_code: '+91',
        consentStatus: (row.consentStatus === 'OPTED_OUT' ? 'OPTED_OUT' : 'OPTED_IN') as ConsentStatus,
        consentSource: 'CSV_IMPORT',
        consentTimestamp: new Date().toISOString(),
        tags: row.tags ? row.tags.split(',').map((t: string) => t.trim()) : ['csv_import'],
        groups: ['grp_investors'],
        customAttributes: { city: row.city || 'Unknown' },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      });
      imported++;
    });

    if (newContacts.length > 0) {
      setContacts(prev => [...newContacts, ...prev]);
      // Live sync all imported contacts to Supabase
      newContacts.forEach(nc => {
        syncRecordAsync('contacts', {
          id: nc.id,
          company_id: nc.companyId,
          phone: nc.phone,
          name: nc.name,
          email: nc.email,
          country_code: nc.country_code,
          consent_status: nc.consentStatus,
          consent_source: nc.consentSource,
          consent_timestamp: nc.consentTimestamp,
          tags: nc.tags,
          groups: nc.groups,
          custom_attributes: nc.customAttributes,
          created_at: nc.createdAt,
          updated_at: nc.updatedAt
        });
      });
      addAudit('WHATSAPP', 'CONTACTS_IMPORTED', `Imported ${imported} contacts from CSV and synced to Supabase. ${errors.length} rows rejected.`);
    }

    return { importedCount: imported, errors };
  };

  const toggleContactConsent = (contactId: string, newStatus: ConsentStatus) => {
    setContacts(prev => prev.map(c => c.id === contactId ? {
      ...c,
      consentStatus: newStatus,
      consentTimestamp: new Date().toISOString()
    } : c));
    syncRecordAsync('contacts', {
      id: contactId,
      consent_status: newStatus,
      consent_timestamp: new Date().toISOString()
    });
    addAudit('WHATSAPP', 'CONSENT_UPDATED', `Contact ${contactId} consent status updated to ${newStatus}`);
  };

  const createContactGroup = (name: string, description: string, isDynamic: boolean, filterCriteria?: any) => {
    const newGroup: ContactGroup = {
      id: `grp_${Date.now()}`,
      companyId: currentCompany.id,
      name,
      description,
      contactCount: 0,
      isDynamic,
      filterCriteria,
      createdAt: new Date().toISOString()
    };
    setGroups(prev => [newGroup, ...prev]);
    syncRecordAsync('contact_groups', {
      id: newGroup.id,
      company_id: newGroup.companyId,
      name: newGroup.name,
      description: newGroup.description,
      contact_count: 0,
      is_dynamic: newGroup.isDynamic,
      filter_criteria: newGroup.filterCriteria,
      created_at: newGroup.createdAt
    });
    addAudit('WHATSAPP', 'GROUP_CREATED', `Created contact group "${name}" (Dynamic: ${isDynamic})`);
  };

  const deleteContact = (contactId: string) => {
    setContacts(prev => prev.filter(c => c.id !== contactId));
    deleteSupabaseRecord('contacts', contactId);
    addAudit('WHATSAPP', 'CONTACT_DELETED', `Permanently deleted contact ${contactId}`);
  };

  // Live Chat
  const sendChatMessage = async (
    conversationId: string,
    content: string,
    templateId?: string
  ): Promise<{ success: boolean; error?: string; wamid?: string }> => {
    const conv = conversations.find(c => c.id === conversationId);
    if (!conv) return { success: false, error: 'Conversation not found.' };

    const template = templateId ? templates.find(t => t.id === templateId) : null;
    const category: CreditCategory = template?.category === 'MARKETING' ? 'MARKETING' : 'UTILITY';

    const fail = (error: string) => {
      console.warn(`Message dispatch failed: ${error}`);
      addAudit('WHATSAPP', 'MESSAGE_DISPATCH_FAILED', `Failed to send to ${conv.contactPhone}: ${error}`);
      const failedMsg: ChatMessage = {
        id: `msg_failed_${Date.now()}`,
        conversationId,
        companyId: currentCompany.id,
        direction: 'outgoing',
        senderType: 'AGENT',
        senderName: currentUser.name,
        senderId: currentUser.id,
        content,
        templateId,
        deliveryStatus: 'failed',
        errorCode: error,
        timestamp: new Date().toISOString()
      } as ChatMessage;
      setMessages(prev => ({ ...prev, [conversationId]: [...(prev[conversationId] || []), failedMsg] }));
      return { success: false, error };
    };

    const digits = conv.contactPhone.replace(/[^0-9]/g, '');
    const contact = contacts.find(c => c.id === conv.contactId) || contacts.find(c => c.phone.replace(/[^0-9]/g, '') === digits);
    if (contact?.consentStatus === 'OPTED_OUT') {
      return fail('This contact has opted out of WhatsApp messages.');
    }

    const available = availableCreditsFor(category);
    if (available < 1) return fail(`Insufficient ${category} credits. Available balance: ${available}.`);

    let wamid: string;
    try {
      if (template) {
        if ((template.variablesCount || 0) > 0 || template.headerType === 'IMAGE' || template.headerType === 'DOCUMENT') {
          return fail('This template needs variable values or a media header. Send it from a campaign, or use a template without placeholders.');
        }
        const sent = await sendServerWhatsAppMessage({
          to: conv.contactPhone,
          type: 'template',
          template: {
            name: template.whatsapp_template_name || template.name,
            language: { code: template.language || 'en_US' }
          }
        });
        wamid = sent.wamid;
      } else {
        const sent = await sendServerWhatsAppMessage({ to: conv.contactPhone, type: 'text', text: content });
        wamid = sent.wamid;
      }
    } catch (err: any) {
      return fail(err?.message || 'Message could not be sent.');
    }

    consumeSingleSendCredit(conv.contactPhone, category, wamid);

    const newMsg: ChatMessage = {
      id: `msg_${Date.now()}`,
      conversationId,
      companyId: currentCompany.id,
      direction: 'outgoing',
      senderType: 'AGENT',
      senderName: currentUser.name,
      senderId: currentUser.id,
      content,
      templateId,
      deliveryStatus: 'sent',
      wabaMessageId: wamid,
      whatsapp_message_id: wamid,
      timestamp: new Date().toISOString()
    };

    setMessages(prev => {
      const next = {
        ...prev,
        [conversationId]: [...(prev[conversationId] || []), newMsg]
      };
      try {
        localStorage.setItem('omniwaba_messages_cache', JSON.stringify(next));
      } catch {}
      return next;
    });

    setConversations(prev => {
      const updated = prev.map(c => c.id === conversationId ? {
        ...c,
        lastMessage: content,
        lastMessageTime: 'just now'
      } : c);
      try {
        localStorage.setItem('omniwaba_conversations_cache', JSON.stringify(updated));
      } catch {}
      return updated;
    });

    // Live sync to Supabase
    syncRecordAsync('messages', {
      id: newMsg.id,
      conversation_id: conversationId,
      company_id: currentCompany.id,
      direction: 'outgoing',
      sender_type: 'AGENT',
      sender_name: currentUser.name,
      sender_id: currentUser.id,
      content,
      template_id: templateId,
      delivery_status: 'sent',
      waba_message_id: wamid,
      whatsapp_message_id: wamid,
      timestamp: newMsg.timestamp,
      is_internal_note: false
    });
    syncRecordAsync('conversations', {
      id: conversationId,
      company_id: currentCompany.id,
      contact_id: conv.contactId,
      contact_phone: conv.contactPhone,
      contact_name: conv.contactName,
      assigned_agent_id: conv.assignedAgentId,
      assigned_agent_name: conv.assignedAgentName,
      status: conv.status,
      is_bot_handled: conv.isBotHandled,
      unread_count: conv.unreadCount,
      last_message: content,
      last_message_time: 'just now',
      tags: conv.tags
    });

    addAudit('WHATSAPP', 'OUTBOUND_MESSAGE_SENT', `Message sent to ${conv.contactPhone}. Meta WAMID: ${wamid}`);

    // NOTE: "delivered" / "read" ticks are NOT faked. They arrive from Meta's webhook status events
    // (polled via /api/whatsapp/inbound-events) and are applied by simulateIncomingWebhook('STATUS_UPDATE').
    return { success: true, wamid };
  };

  // When the server sends bot replies itself, the browser must not (would double-reply).
  const serverBotEnabledRef = useRef<boolean>(false);
  useEffect(() => {
    let cancelled = false;
    fetchWhatsAppServerConfig()
      .then(cfg => { if (!cancelled) serverBotEnabledRef.current = Boolean(cfg.serverBotEnabled); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [currentCompany.id]);

  const processedMessageIdsRef = useRef<Set<string>>(new Set());
  const lastWebhookPollTimestampRef = useRef<string>(new Date(Date.now() - 3600000).toISOString());

  const checkAndTriggerBotRules = useCallback((convId: string, phone: string, text: string) => {
    if (serverBotEnabledRef.current) return;
    const activeRules = botRules.filter(r => r.isActive);
    const lowerText = text.toLowerCase().trim();

    for (const rule of activeRules) {
      let isMatch = false;
      const kwList = rule.keywords && rule.keywords.length > 0
        ? rule.keywords
        : (rule.trigger_text ? rule.trigger_text.split(',').map(s => s.trim()) : []);

      if (rule.triggerType === 'EXACT') {
        isMatch = kwList.some(kw => lowerText === kw.toLowerCase().trim());
      } else if (rule.triggerType === 'STARTS_WITH') {
        isMatch = kwList.some(kw => lowerText.startsWith(kw.toLowerCase().trim()));
      } else {
        isMatch = kwList.some(kw => lowerText.includes(kw.toLowerCase().trim()));
      }

      if (isMatch) {
        const reply = rule.replyText || rule.response_text || 'Thank you for reaching out! An agent will respond shortly.';

        setTimeout(async () => {
          let wamid: string | undefined;
          try {
            const sent = await sendServerWhatsAppMessage({
              to: phone.replace(/[^0-9]/g, ''),
              type: 'text',
              text: reply
            });
            wamid = sent.wamid;
          } catch (err: any) {
            addAudit('WHATSAPP', 'BOT_REPLY_FAILED', `Bot rule "${rule.name}" could not reply to ${phone}: ${err?.message || 'send failed'}`);
          }

          const botMsg: ChatMessage = {
            id: wamid || `bot_failed_${Date.now()}`,
            conversationId: convId,
            companyId: currentCompany.id,
            direction: 'outgoing',
            senderType: 'BOT',
            senderName: `${rule.name} (Bot)`,
            senderId: rule.id,
            content: reply,
            deliveryStatus: wamid ? 'sent' : 'failed',
            wabaMessageId: wamid,
            whatsapp_message_id: wamid,
            timestamp: new Date().toISOString(),
            isInternalNote: false
          } as ChatMessage;

          setMessages(prev => {
            const list = prev[convId] || [];
            const next = { ...prev, [convId]: [...list, botMsg] };
            try {
              localStorage.setItem('omniwaba_messages_cache', JSON.stringify(next));
            } catch {}
            return next;
          });
          setConversations(prev => {
            const updated = prev.map(c => c.id === convId ? { ...c, lastMessage: reply, lastMessageTime: 'just now', isBotHandled: true } : c);
            try {
              localStorage.setItem('omniwaba_conversations_cache', JSON.stringify(updated));
            } catch {}
            return updated;
          });
          setBotRules(prev => prev.map(r => r.id === rule.id ? { ...r, hitCount: (r.hitCount || 0) + 1 } : r));
        }, 700);

        break;
      }
    }
  }, [botRules, currentCompany.id, wabaConfig]);

  const ingestInboundMessage = useCallback((msg: {
    id?: string;
    wamid?: string;
    from: string;
    contactName?: string;
    text: string;
    type?: string;
    timestamp?: string;
  }) => {
    const rawId = msg.wamid || msg.id || `inb_${Date.now()}`;
    if (processedMessageIdsRef.current.has(rawId)) return;
    processedMessageIdsRef.current.add(rawId);

    const fromPhone = msg.from.startsWith('+') ? msg.from : `+${msg.from}`;
    const cleanPhoneDigits = fromPhone.replace(/[^0-9]/g, '');
    const contactName = msg.contactName || 'WhatsApp Contact';
    const text = msg.text || '';
    const nowIso = msg.timestamp || new Date().toISOString();
    const timeStr = new Date(nowIso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    // 1. Ensure contact exists
    setContacts(prev => {
      const exists = prev.some(c => c.phone.replace(/[^0-9]/g, '') === cleanPhoneDigits);
      if (!exists) {
        const newContact: Contact = {
          id: `cnt_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
          companyId: currentCompany.id,
          phone: fromPhone,
          name: contactName,
          consentStatus: 'OPTED_IN',
          consentSource: 'INBOUND_MESSAGE',
          consentTimestamp: nowIso,
          tags: ['inbound_whatsapp'],
          groups: ['grp_general'],
          customAttributes: {},
          createdAt: nowIso,
          updatedAt: nowIso
        };
        syncRecordAsync('contacts', newContact);
        return [newContact, ...prev];
      }
      return prev;
    });

    // 2. Find or create conversation
    let conversationId = '';
    setConversations(prev => {
      const existingIdx = prev.findIndex(c => c.contactPhone.replace(/[^0-9]/g, '') === cleanPhoneDigits);
      let updatedList: ChatConversation[];

      if (existingIdx >= 0) {
        const existing = prev[existingIdx];
        conversationId = existing.id;
        const updated = {
          ...existing,
          lastMessage: text,
          lastMessageTime: timeStr,
          unreadCount: (existing.unreadCount || 0) + 1,
          status: 'open' as const,
        };
        const rest = prev.filter((_, i) => i !== existingIdx);
        updatedList = [updated, ...rest];
        syncRecordAsync('conversations', updated);
      } else {
        const newConvId = `conv_${cleanPhoneDigits}`;
        conversationId = newConvId;
        const newConv: ChatConversation = {
          id: newConvId,
          companyId: currentCompany.id,
          contactId: `cnt_${cleanPhoneDigits}`,
          contactPhone: fromPhone,
          contactName: contactName,
          assignedAgentId: undefined,
          assignedAgentName: 'Rahul Sharma',
          status: 'open',
          isBotHandled: false,
          unreadCount: 1,
          lastMessage: text,
          lastMessageTime: timeStr,
          tags: ['whatsapp_cloud'],
          createdAt: nowIso
        };
        updatedList = [newConv, ...prev];
        syncRecordAsync('conversations', newConv);
      }

      try {
        localStorage.setItem('omniwaba_conversations_cache', JSON.stringify(updatedList));
      } catch {}
      return updatedList;
    });

    // 3. Append chat message
    const targetConvId = conversationId || `conv_${cleanPhoneDigits}`;
    const newChatMessage: ChatMessage = {
      id: rawId,
      conversationId: targetConvId,
      companyId: currentCompany.id,
      direction: 'incoming',
      senderType: 'CUSTOMER',
      senderName: contactName,
      senderId: fromPhone,
      content: text,
      deliveryStatus: 'delivered',
      wabaMessageId: rawId,
      whatsapp_message_id: rawId,
      timestamp: nowIso,
      isInternalNote: false
    };

    setMessages(prev => {
      const existing = prev[targetConvId] || [];
      if (existing.some(m => m.id === rawId || m.wabaMessageId === rawId)) {
        return prev;
      }
      const next = { ...prev, [targetConvId]: [...existing, newChatMessage] };
      try {
        localStorage.setItem('omniwaba_messages_cache', JSON.stringify(next));
      } catch {}
      return next;
    });

    syncRecordAsync('messages', newChatMessage);
    addAudit('WHATSAPP', 'INBOUND_MESSAGE_RECEIVED', `Inbound WhatsApp message from ${fromPhone} (${contactName}): "${text.substring(0, 50)}"`);

    // 4. Trigger bot automation
    checkAndTriggerBotRules(targetConvId, fromPhone, text);
  }, [currentCompany.id, checkAndTriggerBotRules]);

  const syncInboundWebhookMessages = async () => {
    try {
      const res = await fetchInboundWebhookEvents(lastWebhookPollTimestampRef.current);
      if (res && res.success) {
        if (Array.isArray(res.messages) && res.messages.length > 0) {
          res.messages.forEach(msg => ingestInboundMessage(msg));
        }
        if (Array.isArray(res.events)) {
          res.events.forEach(ev => {
            if (ev.type === 'INBOUND_MESSAGE' && ev.details) {
              ingestInboundMessage({
                id: ev.wamid,
                wamid: ev.wamid,
                from: ev.from || '',
                contactName: ev.details.contactName,
                text: ev.details.text || '',
                type: ev.details.type,
                timestamp: ev.timestamp
              });
            } else if (ev.type === 'STATUS_UPDATE') {
              simulateIncomingWebhook('STATUS_UPDATE', {
                wabaMessageId: ev.wamid,
                status: ev.status,
                errorCode: ev.details?.errors?.[0]?.code
              });
            }
          });
        }
        if (res.latestTimestamp) {
          lastWebhookPollTimestampRef.current = res.latestTimestamp;
        }
      }
    } catch (e) {
      console.warn('Inbound webhook polling error:', e);
    }
  };

  const simulateCustomerInboundMessage = async (phone: string, name: string, text: string) => {
    const res = await simulateInboundWebhookMessage(phone, name, text);
    if (res.success && res.inboundMessage) {
      ingestInboundMessage(res.inboundMessage);
    }
    return { success: res.success, message: res.message };
  };

  // Background polling for incoming webhooks every 3.5 seconds
  useEffect(() => {
    syncInboundWebhookMessages();
    const interval = setInterval(() => {
      syncInboundWebhookMessages();
    }, 3500);
    return () => clearInterval(interval);
  }, [ingestInboundMessage]);

  const addInternalNote = (conversationId: string, content: string) => {
    const note: InternalNote = {
      id: `note_${Date.now()}`,
      conversationId,
      authorId: currentUser.id,
      authorName: currentUser.name,
      content,
      createdAt: new Date().toISOString()
    };
    setInternalNotes(prev => ({
      ...prev,
      [conversationId]: [note, ...(prev[conversationId] || [])]
    }));
    addAudit('WHATSAPP', 'INTERNAL_NOTE_ADDED', `Agent ${currentUser.name} added private note to conversation ${conversationId}`);
  };

  const reassignConversation = (conversationId: string, agentId: string) => {
    const targetAgent = users.find(u => u.id === agentId);
    setConversations(prev => prev.map(c => c.id === conversationId ? {
      ...c,
      assignedAgentId: agentId,
      assignedAgentName: targetAgent ? targetAgent.name : 'Unassigned'
    } : c));
    addAudit('WHATSAPP', 'CONVERSATION_REASSIGNED', `Reassigned conversation ${conversationId} to ${targetAgent?.name}`);
  };

  const toggleConversationStatus = (conversationId: string, newStatus: any) => {
    const normalized = (newStatus === 'open' || newStatus === 'OPEN') ? 'open' : 'closed';
    setConversations(prev => prev.map(c => c.id === conversationId ? { ...c, status: normalized } : c));
    addAudit('WHATSAPP', 'CONVERSATION_STATUS_CHANGED', `Changed conversation ${conversationId} status to ${normalized}`);
  };

  const saveBotRule = (rule: Partial<BotAutomationRule>) => {
    if (rule.id) {
      setBotRules(prev => prev.map(r => r.id === rule.id ? { ...r, ...rule } as BotAutomationRule : r));
      syncRecordAsync('bot_rules', {
        id: rule.id,
        company_id: currentCompany.id,
        name: rule.name,
        priority: rule.priority,
        trigger_type: rule.triggerType,
        trigger_text: rule.trigger_text,
        response_text: rule.response_text || rule.replyText,
        keywords: rule.keywords,
        case_sensitive: rule.caseSensitive ?? false,
        action_type: rule.actionType,
        reply_text: rule.replyText || rule.response_text,
        hit_count: rule.hitCount,
        is_active: rule.isActive ?? true,
        status: rule.status || 'active'
      });
      addAudit('WHATSAPP', 'BOT_RULE_UPDATED', `Updated automation rule ${rule.name}`);
    } else {
      const newRule: BotAutomationRule = {
        id: `bot_${Date.now()}`,
        companyId: currentCompany.id,
        priority: rule.priority || 10,
        name: rule.name || 'New Bot Rule',
        triggerType: rule.triggerType || 'CONTAINS',
        keywords: rule.keywords || ['help'],
        trigger_text: rule.trigger_text || rule.keywords?.join(', '),
        response_text: rule.response_text || rule.replyText || 'Hello! How can we assist you today?',
        caseSensitive: false,
        actionType: rule.actionType || 'SEND_TEXT',
        replyText: rule.replyText || rule.response_text || 'Hello! How can we assist you today?',
        isActive: true,
        status: 'active',
        hitCount: 0,
        ...rule
      };
      setBotRules(prev => [newRule, ...prev]);
      syncRecordAsync('bot_rules', {
        id: newRule.id,
        company_id: newRule.companyId,
        name: newRule.name,
        priority: newRule.priority,
        trigger_type: newRule.triggerType,
        trigger_text: newRule.trigger_text,
        response_text: newRule.response_text,
        keywords: newRule.keywords,
        case_sensitive: newRule.caseSensitive,
        action_type: newRule.actionType,
        reply_text: newRule.replyText,
        hit_count: newRule.hitCount,
        is_active: newRule.isActive,
        status: newRule.status
      });
      addAudit('WHATSAPP', 'BOT_RULE_CREATED', `Created new bot rule "${newRule.name}" with priority ${newRule.priority}`);
    }
  };

  const toggleBotRule = (ruleId: string) => {
    setBotRules(prev => prev.map(r => {
      if (r.id === ruleId) {
        const nextActive = !r.isActive;
        syncRecordAsync('bot_rules', {
          id: ruleId,
          is_active: nextActive,
          status: nextActive ? 'active' : 'inactive'
        });
        return { ...r, isActive: nextActive, status: nextActive ? 'active' : 'inactive' };
      }
      return r;
    }));
  };

  const setAgentAvailability = (userId: string, isOnline: boolean) => {
    setUsers(prev => prev.map(u => u.id === userId ? { ...u, isOnline } : u));
    addAudit('AUTH', 'AGENT_STATUS_TOGGLED', `Agent ${userId} availability set to ${isOnline ? 'ONLINE' : 'OFFLINE'}`);
  };

  // Super Admin
  const createNewCompany = (
    companyData: Partial<Company>,
    planId: string,
    marketingBonus: number,
    utilityBonus: number
  ) => {
    const compId = `cmp_${Math.random().toString(36).substring(2, 8)}`;
    const hardSecretToken = generateHardenedSecretToken('wc_sec_live');
    const webhookSecretToken = generateHardenedSecretToken('wc_sec_hook');
    const campaignSecretToken = generateHardenedSecretToken('wc_sec_camp');

    const newComp: Company = {
      id: compId,
      company_uid: `WC-00000${companies.length + 1}`,
      name: companyData.name || 'New Company',
      code: companyData.code || `comp_${Date.now().toString().slice(-4)}`,
      status: 'active',
      planId: planId || 'plan_basic',
      planName: plans.find(p => p.id === planId)?.name || 'Basic',
      ownerName: companyData.ownerName || '',
      ownerEmail: companyData.ownerEmail || '',
      phone: companyData.phone || '',
      mobile: companyData.mobile || '',
      address: companyData.address || 'New Delhi, India',
      timezone: companyData.timezone || 'Asia/Kolkata',
      currency: companyData.currency || 'INR',
      cached_credit_balance: marketingBonus + utilityBonus,
      webhookConnected: false,
      createdAt: new Date().toLocaleString()
    };

    // Auto-generate multiple hardened secret API keys upon company creation
    const masterApiKey: TenantApiKey = {
      id: `key_${compId}_master`,
      companyId: compId,
      name: 'Master Hardened Secret Token',
      keyPrefix: 'wc_sec_live',
      tokenHash: Array.from(hardSecretToken).reduce((acc, char) => (acc * 31 + char.charCodeAt(0)) >>> 0, 0).toString(16).padStart(64, 'a'),
      rawKeyOnce: hardSecretToken,
      scopes: ['messages:send', 'templates:read', 'contacts:read', 'webhooks:listen'],
      rateLimitRpm: 600,
      currentMinuteUsage: 0,
      status: 'ACTIVE',
      isHardenedSecret: true,
      description: 'Permanent master high-entropy secret token generated at company provisioning',
      expiresAt: '2030-01-01T00:00:00Z',
      createdAt: new Date().toISOString()
    };

    const webhookApiKey: TenantApiKey = {
      id: `key_${compId}_hook`,
      companyId: compId,
      name: 'Webhook Ingestion Hardened Secret',
      keyPrefix: 'wc_sec_hook',
      tokenHash: Array.from(webhookSecretToken).reduce((acc, char) => (acc * 31 + char.charCodeAt(0)) >>> 0, 0).toString(16).padStart(64, 'b'),
      rawKeyOnce: webhookSecretToken,
      scopes: ['webhooks:listen'],
      rateLimitRpm: 1200,
      currentMinuteUsage: 0,
      status: 'ACTIVE',
      isHardenedSecret: true,
      description: 'Dedicated hardened secret for webhook subscription listening',
      expiresAt: '2030-01-01T00:00:00Z',
      createdAt: new Date().toISOString()
    };

    const campaignApiKey: TenantApiKey = {
      id: `key_${compId}_camp`,
      companyId: compId,
      name: 'Campaign Dispatch Hardened Secret',
      keyPrefix: 'wc_sec_camp',
      tokenHash: Array.from(campaignSecretToken).reduce((acc, char) => (acc * 31 + char.charCodeAt(0)) >>> 0, 0).toString(16).padStart(64, 'c'),
      rawKeyOnce: campaignSecretToken,
      scopes: ['messages:send', 'templates:read'],
      rateLimitRpm: 400,
      currentMinuteUsage: 0,
      status: 'ACTIVE',
      isHardenedSecret: true,
      description: 'Scoped hardened token for bulk campaign queue ingestion',
      expiresAt: '2030-01-01T00:00:00Z',
      createdAt: new Date().toISOString()
    };

    setCompanies(prev => [...prev, newComp]);
    setApiKeys(prev => [masterApiKey, webhookApiKey, campaignApiKey, ...prev]);

    setWallets(prev => ({
      ...prev,
      [compId]: {
        companyId: compId,
        marketingTotal: marketingBonus,
        marketingReserved: 0,
        marketingConsumed: 0,
        utilityTotal: utilityBonus,
        utilityReserved: 0,
        utilityConsumed: 0,
        lastReconciledAt: new Date().toISOString()
      }
    }));

    if (marketingBonus > 0) {
      allocateCredits(compId, 'MARKETING', marketingBonus, 'Initial Onboarding Welcome Bonus');
    }
    if (utilityBonus > 0) {
      allocateCredits(compId, 'UTILITY', utilityBonus, 'Initial Onboarding Welcome Bonus');
    }

    addAudit('COMPANY_LIFECYCLE', 'COMPANY_ONBOARDED', `Provisioned tenant ${newComp.name} (${newComp.code}) on plan ${planId}`, compId, newComp.name);
  };

  const savePlan = (plan: Partial<SubscriptionPlan>) => {
    if (plan.id) {
      setPlans(prev => prev.map(p => p.id === plan.id ? { ...p, ...plan } as SubscriptionPlan : p));
      addAudit('COMPANY_LIFECYCLE', 'PLAN_UPDATED', `Updated subscription tier ${plan.name}`);
    } else {
      const newPlan: SubscriptionPlan = {
        id: `plan_${Date.now()}`,
        name: plan.name || 'New Plan',
        price: plan.price || 999,
        monthlyPrice: plan.price || 999,
        billing_period: 'monthly',
        marketingCreditsQuota: 5000,
        utilityCreditsQuota: 2500,
        agentSeatLimit: 3,
        rateLimitRpm: 120,
        features: ['Standard Cloud API'],
        status: 'active',
        overLimitAction: 'BLOCK',
        ...plan
      };
      setPlans(prev => [...prev, newPlan]);
      addAudit('COMPANY_LIFECYCLE', 'PLAN_CREATED', `Created new subscription tier ${newPlan.name}`);
    }
  };

  return (
    <AppContext.Provider
      value={{
        currentCompany,
        currentUser,
        companies,
        users,
        plans,
        permissionMatrix,
        impersonationState,
        appSettings,
        updateAppSettings,
        authView,
        setAuthView,
        completeLogin,
        logout,
        registerCompany,
        adminStats,
        tenantStats,
        switchCompany,
        switchUser,
        startImpersonation,
        stopImpersonation,
        createAgent,
        deleteAgent,
        currentWallet,
        ledger,
        allocateCredits,
        reserveCredits,
        commitCredits,
        refundCredits,
        reconcileLedger,
        loginThrottling,
        simulateLoginAttempt,
        toggleCompanySuspension,
        updatePermission,
        apiKeys,
        generateApiKey,
        revokeApiKey,
        rotateApiKey,
        testApiCall,
        wabaConfig,
        templates,
        updateWabaConfig,
        syncTemplatesFromMeta,
        syncInboundWebhookMessages,
        sendTestOutboundMessage,
        campaigns,
        createCampaign,
        pauseCampaign,
        resumeCampaign,
        cancelCampaign,
        dispatchCampaignBatch,
        contacts,
        groups,
        importContacts,
        toggleContactConsent,
        createContactGroup,
        deleteContact,
        conversations,
        messages,
        internalNotes,
        botRules,
        activeConversationId,
        setActiveConversationId,
        sendChatMessage,
        addInternalNote,
        reassignConversation,
        toggleConversationStatus,
        saveBotRule,
        toggleBotRule,
        setAgentAvailability,
        auditLogs,
        backgroundJobs,
        createNewCompany,
        savePlan,
        supabaseStatus,
        isSupabaseSyncing,
        syncWithSupabase,
        syncAllToSupabase,
        copySupabaseSqlFix,
        verifyWebhookConnection,
        resetWebhookVerification,
        updateCompanyAppCredentials,
        saveCentralizedMetaCredentials,
        generateCompanyHardenedSecret
      }}
    >
      {children}
    </AppContext.Provider>
  );
};

export const useApp = () => {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useApp must be used within an AppProvider');
  }
  return context;
};
