import { z } from 'zod';

// The release gate still requires separate approval of consumer consent and
// commercial terms. This version describes only the specified personal license.
export const personalLicenseSchema = z.object({ version: z.literal('personal-use-v1'),
  text: z.literal('Personal reading and printing only. No commercial resale, redistribution, or republication. Includes the exact purchased edition only.') }).strict();
export const PERSONAL_USE_LICENSE = personalLicenseSchema.parse({ version: 'personal-use-v1',
  text: 'Personal reading and printing only. No commercial resale, redistribution, or republication. Includes the exact purchased edition only.' });
