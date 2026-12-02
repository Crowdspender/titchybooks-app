import { createHash } from 'node:crypto';
import { z } from 'zod';

export const readinessIdentity = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_./-]{0,199}$/);
export const readinessDigest = z.string().regex(/^[a-f0-9]{64}$/);
export const readinessScopeSchema = z.enum(['DIGITAL_SALES', 'PHYSICAL_SALES', 'PRODUCTION']);
export type ReadinessScope = z.infer<typeof readinessScopeSchema>;
export const retentionClassSchema = z.enum([
  'MASTERS', 'DELIVERED_DIGITAL_COPIES', 'EDITIONS', 'PURCHASE_FINANCE', 'RIGHTS_CONSENT', 'PHYSICAL_FULFILLMENT',
]);
export type RetentionClass = z.infer<typeof retentionClassSchema>;
export const readinessPolicyKindSchema = z.enum([
  'COMMERCE_CORE', 'CONTENT_RIGHTS', 'PRIVACY', 'SHARED_ECONOMICS',
  'DIGITAL_TERMS', 'DIGITAL_ECONOMICS', 'DIGITAL_FINANCE',
  'PHYSICAL_ECONOMICS', 'SHIPPING', 'PHYSICAL_DELIVERY', 'PHYSICAL_FINANCE', 'PRODUCTION_SERVICE',
  'RETENTION_MASTERS', 'RETENTION_DIGITAL_COPIES', 'RETENTION_EDITIONS',
  'RETENTION_PURCHASE_FINANCE', 'RETENTION_RIGHTS_CONSENT', 'RETENTION_PHYSICAL_FULFILLMENT',
]);
export type ReadinessPolicyKind = z.infer<typeof readinessPolicyKindSchema>;

const commonSales = ['COMMERCE_CORE', 'CONTENT_RIGHTS', 'PRIVACY', 'SHARED_ECONOMICS',
  'RETENTION_MASTERS', 'RETENTION_EDITIONS', 'RETENTION_PURCHASE_FINANCE', 'RETENTION_RIGHTS_CONSENT'] as const;
const requirements: Record<ReadinessScope, readonly ReadinessPolicyKind[]> = {
  DIGITAL_SALES: [...commonSales, 'DIGITAL_TERMS', 'DIGITAL_ECONOMICS', 'DIGITAL_FINANCE', 'RETENTION_DIGITAL_COPIES'],
  PHYSICAL_SALES: [...commonSales, 'PHYSICAL_ECONOMICS', 'SHIPPING', 'PHYSICAL_DELIVERY',
    'PHYSICAL_FINANCE', 'PRODUCTION_SERVICE', 'RETENTION_PHYSICAL_FULFILLMENT'],
  PRODUCTION: ['CONTENT_RIGHTS', 'PRIVACY', 'PRODUCTION_SERVICE', 'PHYSICAL_DELIVERY',
    'RETENTION_MASTERS', 'RETENTION_EDITIONS', 'RETENTION_RIGHTS_CONSENT', 'RETENTION_PHYSICAL_FULFILLMENT'],
};
const retentionRequirements: Record<ReadinessScope, readonly RetentionClass[]> = {
  DIGITAL_SALES: ['MASTERS', 'DELIVERED_DIGITAL_COPIES', 'EDITIONS', 'PURCHASE_FINANCE', 'RIGHTS_CONSENT'],
  PHYSICAL_SALES: ['MASTERS', 'EDITIONS', 'PURCHASE_FINANCE', 'RIGHTS_CONSENT', 'PHYSICAL_FULFILLMENT'],
  PRODUCTION: ['MASTERS', 'EDITIONS', 'RIGHTS_CONSENT', 'PHYSICAL_FULFILLMENT'],
};
export function requiredPolicies(scope: ReadinessScope): readonly ReadinessPolicyKind[] {
  return Object.freeze([...requirements[readinessScopeSchema.parse(scope)]]);
}
export function requiredRetentionClasses(scope: ReadinessScope): readonly RetentionClass[] {
  return Object.freeze([...retentionRequirements[readinessScopeSchema.parse(scope)]]);
}
export function affectedReadinessScopes(kinds: readonly ReadinessPolicyKind[]): ReadinessScope[] {
  const changed = kinds.map(kind => readinessPolicyKindSchema.parse(kind));
  return readinessScopeSchema.options.filter(scope => requirements[scope].some(kind => changed.includes(kind)));
}
export function salesScopesForFormats(formats: readonly ('DIGITAL' | 'PHYSICAL')[]): ReadinessScope[] {
  const input = z.array(z.enum(['DIGITAL', 'PHYSICAL'])).min(1).max(100).parse(formats);
  return [...new Set(input)].sort().map(format => format === 'DIGITAL' ? 'DIGITAL_SALES' : 'PHYSICAL_SALES');
}

/** Fixed local serialization: sorted keys, finite safe integers, plain JSON only.
 * This is not an assertion of compatibility with an external JCS implementation.
 * No implicit omission, Date/toJSON conversion, floats, or private key handling. */
export function readinessCanonicalJson(value: unknown): string {
  let bytes = 0;
  const parts: string[] = [];
  function append(part: string): string {
    bytes += Buffer.byteLength(part, 'utf8');
    if (bytes > 65536) throw new Error('Readiness JSON size limit exceeded');
    parts.push(part);
    return part;
  }
  function encode(node: unknown, depth: number): string {
    if (depth > 16) throw new Error('Readiness JSON nesting limit exceeded');
    if (node === null || typeof node === 'boolean') return append(JSON.stringify(node));
    if (typeof node === 'string') {
      if (node.length > 65536 || node.includes('\u0000') || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(node)) {
        throw new Error('Invalid readiness JSON string');
      }
      return append(JSON.stringify(node));
    }
    if (typeof node === 'number' && Number.isSafeInteger(node)) return append(JSON.stringify(node));
    if (Array.isArray(node)) {
      if (node.length > 1000 || Object.keys(node).length !== node.length || Object.getOwnPropertySymbols(node).length) {
        throw new Error('Invalid readiness JSON array');
      }
      append('[');
      for (let index = 0; index < node.length; index++) {
        if (index) append(',');
        const descriptor = Object.getOwnPropertyDescriptor(node, String(index));
        if (!descriptor || !('value' in descriptor)) throw new Error('Invalid readiness JSON array');
        encode(descriptor.value, depth + 1);
      }
      return append(']');
    }
    if (node && typeof node === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(node))) {
      const keys = Object.keys(node).sort();
      if (keys.length > 1000 || Object.getOwnPropertySymbols(node).length ||
          keys.some(key => !/^[A-Za-z0-9_./:-]{1,200}$/.test(key))) throw new Error('Invalid readiness JSON object');
      append('{');
      for (let index = 0; index < keys.length; index++) {
        const key = keys[index];
        if (index) append(',');
        const descriptor = Object.getOwnPropertyDescriptor(node, key)!;
        if (!('value' in descriptor)) throw new Error('Readiness JSON accessors are forbidden');
        encode(key, depth + 1);
        append(':');
        encode(descriptor.value, depth + 1);
      }
      return append('}');
    }
    throw new Error('Readiness requires plain JSON');
  }
  const encoded = encode(value, 0);
  void encoded;
  return parts.join('');
}
export function readinessHash(value: unknown): string {
  return createHash('sha256').update(readinessCanonicalJson(value), 'utf8').digest('hex');
}

export function readinessPolicyContentDigest(environmentId: string, kind: ReadinessPolicyKind, content: unknown): string {
  return readinessHash({ domain: 'titchybooks:readiness-policy-content:v1', environmentId, kind, content });
}

export const readinessPolicyReferenceSchema = z.object({
  kind: readinessPolicyKindSchema, policyId: readinessIdentity, contentDigest: readinessDigest,
}).strict();
export type ReadinessPolicyReference = z.infer<typeof readinessPolicyReferenceSchema>;
export function policyDependencyManifest(scope: ReadinessScope, raw: unknown) {
  const parsedScope = readinessScopeSchema.parse(scope);
  const references = z.array(readinessPolicyReferenceSchema).max(18).parse(raw);
  const required = requiredPolicies(parsedScope);
  if (references.length !== required.length || new Set(references.map(ref => ref.kind)).size !== references.length ||
      references.some(ref => !required.includes(ref.kind))) throw new Error('Readiness policy dependencies are incomplete');
  return { domain: 'titchybooks:readiness-policy-manifest:v1' as const, scope: parsedScope,
    references: references.sort((a, b) => a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) };
}

export const readinessTechnicalCheckSchema = z.enum([
  'PAYMENT_LIFECYCLE', 'EDITION_DELIVERY', 'FINANCIAL_RECOVERY', 'RIGHTS_CONSENT',
  'STORAGE_PROTECTION', 'FULFILLMENT_RECOVERY',
]);
export type ReadinessTechnicalCheck = z.infer<typeof readinessTechnicalCheckSchema>;
export function requiredTechnicalChecks(scope: ReadinessScope): readonly ReadinessTechnicalCheck[] {
  if (readinessScopeSchema.parse(scope) === 'PRODUCTION') {
    return Object.freeze(['RIGHTS_CONSENT', 'STORAGE_PROTECTION', 'FULFILLMENT_RECOVERY']);
  }
  const checks: ReadinessTechnicalCheck[] = ['PAYMENT_LIFECYCLE', 'EDITION_DELIVERY',
    'FINANCIAL_RECOVERY', 'RIGHTS_CONSENT', 'STORAGE_PROTECTION'];
  if (scope === 'PHYSICAL_SALES') checks.push('FULFILLMENT_RECOVERY');
  return Object.freeze(checks);
}
