import { expect, test, type Page } from '@playwright/test';
import { hash } from 'bcryptjs';
import { db, createUser, cleanupFixtures } from '../fixtures/database';
import { attachVirtualAuthenticator, activateGovernedPrivileges } from '../fixtures/auth-governance';

const password = 'Isolated-security-console-password-42!';

async function signIn(page: Page) {
  const user = await createUser('USER', await hash(password, 10));
  await page.goto('/login');
  await page.getByLabel('Email', { exact: true }).fill(user.email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  return user;
}

test.beforeEach(async ({ context }) => {
  await context.route('**/*', route => ['localhost', '127.0.0.1'].includes(new URL(route.request().url()).hostname)
    ? route.continue() : route.abort());
});
test.afterEach(async ({ page }) => { await page.close(); await cleanupFixtures(); });
test.afterAll(async () => { await db.$disconnect(); });

for (const width of [390, 1440]) {
  test(`the security console enrols, activates and revokes a real passkey without an ADMIN role at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));

    // A plain USER reaches the console: a nonfinancial custodian must never need
    // financial administration to hold an approval capability or manage factors.
    const user = await signIn(page);
    await page.goto('/dashboard/security');
    await expect(page.getByRole('heading', { name: 'Account security', exact: true })).toBeVisible();
    for (const heading of ['Authority', 'Passkeys', 'Signed-in sessions', 'Privileged window', 'Change your password', 'Privileged recovery']) {
      await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    }

    // Missing-permission state, stated rather than hidden.
    await expect(page.getByText('This account is not bound to a governed human identity.')).toBeVisible();
    await expect(page.getByText(/This account holds no privileged capability/)).toBeVisible();
    await expect(page.getByText('No privileged window is open.')).toBeVisible();
    await expect(page.getByText('No passkeys are enrolled on this account.')).toBeVisible();
    await expect(page.getByText('You have no open recovery request.')).toBeVisible();
    await expect(page.getByText('No open request currently needs an authority you hold.')).toBeVisible();

    const authenticator = await attachVirtualAuthenticator(page);
    try {
      await page.getByRole('button', { name: 'Add a passkey' }).click();
      await expect(page.getByText(/Passkey added\. It is pending and holds no authority/)).toBeVisible();
      await expect(page.getByRole('main').getByText('PENDING', { exact: true })).toBeVisible();

      // Enrollment alone grants nothing: the console still reports no capability.
      await expect(page.getByText(/This account holds no privileged capability/)).toBeVisible();

      const enrolled = await db.webAuthnCredential.findFirstOrThrow({
        where: { userId: user.id, revokedAt: null },
        select: { id: true, credentialId: true, publicKey: true, status: true },
      });
      expect(enrolled.status).toBe('PENDING');

      await activateGovernedPrivileges({
        accountId: user.id,
        credential: {
          credentialRecordId: enrolled.id,
          credentialId: enrolled.credentialId,
          publicKey: enrolled.publicKey,
          status: enrolled.status,
        },
        capabilities: ['ACCOUNT_RECOVERY_APPROVAL'],
      });

      await page.reload();
      await expect(page.getByRole('main').getByText('ACTIVE', { exact: true })).toBeVisible();
      // The grant itself is rendered once, as its own definition value. The
      // recovery sections additionally render per-capability counts such as
      // "ACCOUNT_RECOVERY_APPROVAL: 2", so a substring locator resolves to dozens
      // of elements and trips strict mode. The exact locator names the grant, and
      // the count assertion keeps that intent explicit if the console ever renders
      // the bare capability name a second time.
      await expect(page.getByText('ACCOUNT_RECOVERY_APPROVAL', { exact: true })).toHaveCount(1);
      await expect(page.getByText('ACCOUNT_RECOVERY_APPROVAL', { exact: true })).toBeVisible();
      // A granted capability is still not an open window.
      await expect(page.getByText('No privileged window is open.')).toBeVisible();

      // Self-service revocation removes authority only. The credential keeps its
      // status — revoke sets revokedAt and cascades to the elevations it minted,
      // it does not rewrite the enrollment state — so the console must report the
      // revocation alongside the status rather than replacing it.
      await page.getByRole('button', { name: 'Revoke this passkey' }).click();
      await expect(page.getByText(/That passkey was revoked\./)).toBeVisible();
      await expect(page.getByRole('main').getByText('ACTIVE — revoked', { exact: true })).toBeVisible();
      await expect(page.getByText(/\(USER_REVOKED\)/)).toBeVisible();
      // The control is gone: a revoked factor cannot be revoked again, and the
      // console must not offer it.
      await expect(page.getByRole('button', { name: 'Revoke this passkey' })).toHaveCount(0);
      // Revocation ends the window the factor opened; it does not open one.
      await expect(page.getByText('No privileged window is open.')).toBeVisible();
    } finally {
      await authenticator.detach();
    }

    // Mobile and accessibility: nothing overflows, and every control is named.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    for (const name of ['Add a passkey', 'Revoke every session', 'Request recovery']) {
      await expect(page.getByRole('button', { name })).toBeVisible();
    }
    await expect(page.getByLabel('Current password')).toBeVisible();
    await expect(page.getByLabel('New password (at least 12 characters)')).toBeVisible();
    await expect(page.getByLabel('What do you need?')).toBeVisible();
    expect(errors).toEqual([]);
    await page.screenshot({ path: info.outputPath(`security-console-${width}.png`), fullPage: true });
  });
}
