import { RoleName } from '@prisma/client';

export type PermissionDef = {
  code: string;
  description: string;
  group: string;
};

/** Canonical permission catalog used by seed + config UI. */
export const PERMISSION_CATALOG: PermissionDef[] = [
  {
    code: 'dashboard.read',
    description: 'View dashboard statistics',
    group: 'Dashboard',
  },
  { code: 'users.read', description: 'View users', group: 'Users' },
  { code: 'users.write', description: 'Manage users', group: 'Users' },
  { code: 'listings.read', description: 'View listings', group: 'Listings' },
  { code: 'listings.write', description: 'Manage listings', group: 'Listings' },
  { code: 'enquiries.read', description: 'View enquiries', group: 'Enquiries' },
  {
    code: 'enquiries.write',
    description: 'Manage enquiries',
    group: 'Enquiries',
  },
  {
    code: 'providers.read',
    description: 'View service providers',
    group: 'Service providers',
  },
  {
    code: 'providers.write',
    description: 'Manage service providers',
    group: 'Service providers',
  },
  {
    code: 'settings.write',
    description: 'Manage settings & access control',
    group: 'Settings',
  },
  { code: 'states.read', description: 'View states', group: 'States' },
  { code: 'states.write', description: 'Manage states', group: 'States' },
  {
    code: 'state_admins.read',
    description: 'View state admins',
    group: 'State admins',
  },
  {
    code: 'state_admins.write',
    description: 'Manage state admins',
    group: 'State admins',
  },
  {
    code: 'categories.read',
    description: 'View categories, subcategories, and keywords',
    group: 'Categories',
  },
  {
    code: 'categories.write',
    description: 'Manage categories, subcategories, and keywords',
    group: 'Categories',
  },
  {
    code: 'cms.read',
    description:
      'View FAQ, pages, blogs, links, jobs, help, suggestions, reviews',
    group: 'CMS',
  },
  {
    code: 'cms.write',
    description:
      'Manage FAQ, pages, blogs, links, jobs, help, suggestions, reviews',
    group: 'CMS',
  },
  {
    code: 'volunteers.read',
    description: 'View volunteers',
    group: 'Volunteers',
  },
  {
    code: 'volunteers.write',
    description: 'Manage volunteers',
    group: 'Volunteers',
  },
  {
    code: 'marketplace.read',
    description: 'View marketplace products, buyers, and sellers',
    group: 'Marketplace',
  },
  {
    code: 'marketplace.write',
    description: 'Manage marketplace products, buyers, and sellers',
    group: 'Marketplace',
  },
  {
    code: 'payments.read',
    description: 'View payment records',
    group: 'Payments',
  },
  {
    code: 'payments.write',
    description: 'Manage payment records',
    group: 'Payments',
  },
  { code: 'events.read', description: 'View events', group: 'Events' },
  {
    code: 'events.write',
    description: 'Create and manage events',
    group: 'Events',
  },
];

/** Roles shown on the admin-panel access matrix. */
export const PANEL_ROLES: RoleName[] = [RoleName.ADMIN, RoleName.STATE_ADMIN];

/** Roles that Central Admin can edit on the access matrix. */
export const EDITABLE_ROLES: RoleName[] = [RoleName.STATE_ADMIN];

export const ROLE_LABELS: Record<RoleName, string> = {
  [RoleName.ADMIN]: 'Central Admin',
  [RoleName.STATE_ADMIN]: 'State Admin',
  [RoleName.SERVICE_PROVIDER_ADMIN]: 'Provider Admin',
  [RoleName.VOLUNTEER]: 'Volunteer',
  [RoleName.END_USER]: 'End User',
};

/** Default permission codes per role (seed + reset). ADMIN is always all codes. */
export const DEFAULT_ROLE_PERMISSIONS: Record<RoleName, string[]> = {
  [RoleName.ADMIN]: PERMISSION_CATALOG.map((p) => p.code),
  [RoleName.STATE_ADMIN]: [
    'dashboard.read',
    'users.read',
    'users.write',
    'listings.read',
    'listings.write',
    'enquiries.read',
    'enquiries.write',
    'providers.read',
    'providers.write',
    'states.read',
    'categories.read',
    'categories.write',
    'cms.read',
    'cms.write',
    'volunteers.read',
    'volunteers.write',
    'marketplace.read',
    'marketplace.write',
    'payments.read',
    'payments.write',
    'events.read',
    'events.write',
  ],
  [RoleName.END_USER]: [],
  [RoleName.SERVICE_PROVIDER_ADMIN]: [
    'enquiries.read',
    'enquiries.write',
    'providers.read',
    'providers.write',
    'events.read',
    'events.write',
  ],
  [RoleName.VOLUNTEER]: [
    'volunteers.read',
    'volunteers.write',
    'enquiries.read',
    'enquiries.write',
  ],
};

/** Always granted to STATE_ADMIN regardless of the access-control matrix. */
export const STATE_ADMIN_LOCKED_ON = ['dashboard.read'] as const;

/** Never granted to STATE_ADMIN — they cannot open or manage the State Admins tab. */
export const STATE_ADMIN_LOCKED_OFF = [
  'state_admins.read',
  'state_admins.write',
] as const;

export function applyStateAdminPermissionLocks(
  roleName: RoleName,
  codes: string[],
): string[] {
  const unique = [...new Set(codes)];
  if (roleName !== RoleName.STATE_ADMIN) return unique.sort();
  const set = new Set(unique);
  for (const code of STATE_ADMIN_LOCKED_ON) set.add(code);
  for (const code of STATE_ADMIN_LOCKED_OFF) set.delete(code);
  return [...set].sort();
}

export function stateAdminPermissionLock(code: string): 'on' | 'off' | null {
  if ((STATE_ADMIN_LOCKED_ON as readonly string[]).includes(code)) return 'on';
  if ((STATE_ADMIN_LOCKED_OFF as readonly string[]).includes(code))
    return 'off';
  return null;
}

export const ROLE_DESCRIPTIONS: Record<RoleName, string> = {
  [RoleName.ADMIN]: 'Main platform administrator',
  [RoleName.STATE_ADMIN]: 'State-scoped administrator',
  [RoleName.END_USER]: 'Mobile end user',
  [RoleName.SERVICE_PROVIDER_ADMIN]: 'Service provider administrator',
  [RoleName.VOLUNTEER]: 'Volunteer coordinator',
};
