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
  AppSettings
} from '../types';

export const INITIAL_PLANS: SubscriptionPlan[] = [
  {
    id: 'plan_basic',
    name: 'Starter',
    slug: 'starter',
    price: 1500,
    monthlyPrice: 1500,
    billing_period: 'monthly',
    marketingCreditsQuota: 5000,
    utilityCreditsQuota: 3000,
    message_limit: 8000,
    max_campaign_size: 1000,
    contact_limit: 2000,
    agent_limit: 3,
    agentSeatLimit: 3,
    rateLimitRpm: 120,
    features: ['WhatsApp Cloud API', 'CSV Campaign Wizard', 'Live Chat Inbox', 'Keyword Auto-replies'],
    status: 'active',
    overLimitAction: 'BLOCK'
  },
  {
    id: 'plan_premium',
    name: 'Professional Enterprise',
    slug: 'professional_enterprise',
    price: 3500,
    monthlyPrice: 3500,
    billing_period: 'monthly',
    marketingCreditsQuota: 25000,
    utilityCreditsQuota: 15000,
    message_limit: 40000,
    max_campaign_size: 10000,
    contact_limit: 25000,
    agent_limit: 10,
    agentSeatLimit: 10,
    rateLimitRpm: 300,
    features: ['Unlimited Campaigns', 'Full API Access', 'Multi-Agent Routing', 'Webhook Sync', 'Bot Builder', 'Double-Entry Ledger'],
    status: 'active',
    overLimitAction: 'GRACE_OVERAGE'
  },
  {
    id: 'plan_growth',
    name: 'Scale & Growth',
    slug: 'scale_growth',
    price: 7500,
    monthlyPrice: 7500,
    billing_period: 'monthly',
    marketingCreditsQuota: 60000,
    utilityCreditsQuota: 30000,
    message_limit: 90000,
    max_campaign_size: 25000,
    contact_limit: 60000,
    agent_limit: 25,
    agentSeatLimit: 25,
    rateLimitRpm: 600,
    features: ['High Throughput Concurrency', 'Priority Dispatch Queue', 'Dedicated Webhook Endpoints', 'Dedicated Account Manager'],
    status: 'active',
    overLimitAction: 'GRACE_OVERAGE'
  }
];

export const INITIAL_COMPANIES: Company[] = []; // loaded from the server after sign-in
export const INITIAL_USERS: User[] = []; // loaded from the server after sign-in
export const INITIAL_WALLETS: Record<string, CreditWallet> = {};
export const INITIAL_LEDGER: CreditLedgerEntry[] = [];
export const INITIAL_API_KEYS: TenantApiKey[] = [];
export const INITIAL_WABA_CONFIG: WABAConfig = {
  companyId: '',
  wabaId: '',
  phoneNumberId: '',
  displayPhoneNumber: '',
  verifiedName: '',
  qualityRating: 'GREEN',
  metaTier: 'TIER_1K',
  accessTokenMasked: '',
  webhookVerifyToken: '',
  isConnected: false,
  webhookConnected: false,
  lastSyncedAt: '',
  callbackUrl: ''
};
export const INITIAL_TEMPLATES: MetaTemplate[] = [];
export const INITIAL_GROUPS: ContactGroup[] = [];
export const INITIAL_CONTACTS: Contact[] = [];
export const INITIAL_CAMPAIGNS: Campaign[] = [];

export const INITIAL_CONVERSATIONS: ChatConversation[] = [];
export const INITIAL_MESSAGES: Record<string, ChatMessage[]> = {};
export const INITIAL_INTERNAL_NOTES: Record<string, InternalNote[]> = {};
export const INITIAL_BOT_RULES: BotAutomationRule[] = [];
export const INITIAL_AUDIT_LOGS: AuditLog[] = [];
export const INITIAL_BACKGROUND_JOBS: BackgroundJob[] = [];

export const INITIAL_APP_SETTINGS: AppSettings = {
  enableAgents: true,
  showOnlyAssignedChats: false,
  webhookCallbackUrl: '',
  blacklistedPhoneNumbers: '',
  projectName: 'Webcraft Solution',
  siteUrl: typeof window !== 'undefined' ? window.location.origin : '',
  metaAppId: '',
  metaAppSecret: ''
};


export const INITIAL_PERMISSION_MATRIX: PermissionMatrix = {
  super_admin: {
    canViewAllTenants: true,
    canImpersonate: true,
    canManagePlans: true,
    canAllocateCredits: true,
    canViewAuditLogs: true,
    canEditSystemSettings: true,
    canSuspendTenant: true
  },
  company_admin: {
    canManageAgents: true,
    canConfigureWaba: true,
    canManageApiKeys: true,
    canCreateCampaigns: true,
    canViewLedger: true,
    canManageTemplates: true,
    canManageBots: true,
    canViewAllChats: true,
    canExportContacts: true
  },
  agent: {
    canReplyChats: true,
    canViewAssignedOnly: false,
    canCreateInternalNotes: true,
    canReassignChat: true,
    canViewContacts: true
  }
};
