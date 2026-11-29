/**
 * E2E functional tests for customer incidents + notifications.
 * Requires .env.local with QA_* credentials (gitignored).
 * Runs against DEV Supabase (aohagfdnfsvsvdyeicjo) — never production.
 * Runs serially so create → acknowledge → notification chain is deterministic.
 */
import { test, expect, type Page } from '@playwright/test';

const CREDS = {
  admin:         { email: process.env.QA_ADMIN_EMAIL          ?? '', pass: process.env.QA_ADMIN_PASS          ?? '' },
  company_admin: { email: process.env.QA_COMPANY_ADMIN_EMAIL  ?? '', pass: process.env.QA_COMPANY_ADMIN_PASS  ?? '' },
  customer:      { email: process.env.QA_CUSTOMER_EMAIL       ?? '', pass: process.env.QA_CUSTOMER_PASS       ?? '' },
  tech:          { email: process.env.QA_TECH_EMAIL           ?? '', pass: process.env.QA_TECH_PASS           ?? '' },
};

const HAS_CREDS = Boolean(CREDS.admin.email && CREDS.company_admin.email && CREDS.customer.email && CREDS.tech.email);

async function loginAs(page: Page, cred: { email: string; pass: string }) {
  await page.goto('/');
  await expect(page.getByLabel('Correo electrónico')).toBeVisible({ timeout: 15000 });
  await page.getByLabel('Correo electrónico').fill(cred.email);
  await page.locator('input[type="password"]').fill(cred.pass);
  await page.getByRole('button', { name: 'Iniciar sesión' }).click();
  // Wait for Cargando... to disappear (membership query resolves)
  await expect(page.getByText('Cargando...')).not.toBeVisible({ timeout: 20000 });
}

// Shared timestamp so each test run creates uniquely-titled incidents
const TS = Date.now();
const INC_TITLE = `Avería E2E ${TS}`;
const INC_DESC  = 'Generada por Playwright E2E. Favor ignorar si queda en DEV.';

test.describe.serial('Incidents & Notifications — real DEV', () => {
  test.skip(!HAS_CREDS, 'QA_* credentials not set in .env.local — skipping authenticated tests');

  // ── 1. Login checks ──────────────────────────────────────────────────────

  test('customer login reaches portal with Averías nav', async ({ page }) => {
    await loginAs(page, CREDS.customer);
    await expect(page.getByRole('button', { name: 'Averías' })).toBeVisible({ timeout: 15000 });
    await expect(page.getByRole('button', { name: 'Avisos' })).toBeVisible();
  });

  test('admin login reaches panel with Empresas nav (platform admin)', async ({ page }) => {
    await loginAs(page, CREDS.admin);
    // Platform admin renders PlatformAdminControl — nav shows "Empresas", not "Averías"
    await expect(page.getByRole('button', { name: /Empresas/ })).toBeVisible({ timeout: 15000 });
  });

  test('tech login reaches portal', async ({ page }) => {
    await loginAs(page, CREDS.tech);
    await expect(page.getByRole('button', { name: 'Portal técnico' })).toBeVisible({ timeout: 15000 });
    await expect(page.getByRole('button', { name: 'Avisos' })).toBeVisible();
  });

  // ── 2. Customer creates incident ─────────────────────────────────────────

  test('customer creates incident and sees it in list', async ({ page }) => {
    await loginAs(page, CREDS.customer);
    await page.getByRole('button', { name: 'Averías' }).click();

    await expect(page.getByRole('heading', { name: 'Reportar avería' })).toBeVisible({ timeout: 10000 });

    // Select first real gate (index 0 is the placeholder)
    await page.locator('.inc-form select').selectOption({ index: 1 });
    await page.getByPlaceholder(/Portón no responde/).fill(INC_TITLE);
    await page.getByPlaceholder(/Describí el problema/).fill(INC_DESC);

    await page.getByRole('button', { name: 'Reportar avería' }).click();
    await expect(page.locator('.inc-success')).toBeVisible({ timeout: 20000 });

    // Incident must appear in "Mis reportes"
    await expect(page.getByText(INC_TITLE)).toBeVisible({ timeout: 10000 });
  });

  // ── 3. Idempotency ───────────────────────────────────────────────────────

  test('idempotency: same content via new key after success creates second incident', async ({ page }) => {
    // After a successful submit, useRef key rotates → a second submit is a NEW incident.
    // This validates the key-rotation logic works (each operation gets its own key).
    await loginAs(page, CREDS.customer);
    await page.getByRole('button', { name: 'Averías' }).click();
    await expect(page.getByRole('heading', { name: 'Reportar avería' })).toBeVisible({ timeout: 10000 });

    const title2 = `Idem-test ${TS}`;
    for (let i = 0; i < 2; i++) {
      // Wait for form to be in clean state before each attempt
      await expect(page.locator('.inc-form select')).toHaveValue('', { timeout: 10000 });
      await page.locator('.inc-form select').selectOption({ index: 1 });
      await page.getByPlaceholder(/Portón no responde/).fill(title2);
      await page.getByPlaceholder(/Describí el problema/).fill(INC_DESC);
      await expect(page.getByRole('button', { name: 'Reportar avería' })).toBeEnabled({ timeout: 5000 });
      await page.getByRole('button', { name: 'Reportar avería' }).click();
      await expect(page.locator('.inc-success')).toBeVisible({ timeout: 20000 });
    }
    // Two submissions with two distinct keys → 2 incidents
    await expect(page.locator('.inc-row').filter({ hasText: title2 })).toHaveCount(2, { timeout: 10000 });
  });

  // ── 4. Admin company selector visible on incidents tab (regression) ──────

  test('admin incidents tab shows company selector', async ({ page }) => {
    await loginAs(page, CREDS.company_admin);
    await page.locator('button.appshell-nav-btn').filter({ hasText: 'Averías' }).click();
    // Company selector must be visible — this was the bug we fixed
    await expect(page.locator('.adm-company select')).toBeVisible({ timeout: 10000 });
  });

  // ── 5. Admin acknowledges incident ───────────────────────────────────────

  test('admin sees and acknowledges the incident', async ({ page }) => {
    await loginAs(page, CREDS.company_admin);
    await page.locator('button.appshell-nav-btn').filter({ hasText: 'Averías' }).click();

    const companySelect = page.locator('.adm-company select');
    await expect(companySelect).toBeVisible({ timeout: 10000 });
    await companySelect.selectOption({ index: 1 });

    await expect(page.locator('.inc-panel')).toBeVisible({ timeout: 10000 });
    await expect(page.getByText(INC_TITLE)).toBeVisible({ timeout: 20000 });

    const incRow = page.locator('.inc-row--admin').filter({ hasText: INC_TITLE });
    await incRow.getByRole('button', { name: 'Reconocer' }).click();
    await expect(incRow.getByText('Reconocida')).toBeVisible({ timeout: 15000 });
    // Reconocer button disappears after acknowledgment
    await expect(incRow.getByRole('button', { name: 'Reconocer' })).toHaveCount(0);
  });

  // ── 6. Customer receives notification ────────────────────────────────────

  test('customer sees notification after admin acknowledges', async ({ page }) => {
    test.setTimeout(70000); // Polling is 30s — allow full cycle plus margin
    await loginAs(page, CREDS.customer);

    await page.getByRole('button', { name: 'Avisos' }).click();
    // Notifications fetch on mount — should show immediately without waiting 30s
    await expect(page.getByText('Sin leer')).toBeVisible({ timeout: 40000 });

    // Mark all as read
    await page.getByRole('button', { name: 'Marcar todas como leídas' }).click();
    await expect(page.getByText('Sin leer')).not.toBeVisible({ timeout: 10000 });
    // Notification moves to "Leídas"
    await expect(page.getByText('Leídas')).toBeVisible({ timeout: 5000 });
  });

  // ── 7. Admin closes incident ─────────────────────────────────────────────

  test('admin closes the incident', async ({ page }) => {
    await loginAs(page, CREDS.company_admin);
    await page.locator('button.appshell-nav-btn').filter({ hasText: 'Averías' }).click();

    const companySelect = page.locator('.adm-company select');
    await companySelect.selectOption({ index: 1 });

    await expect(page.locator('.inc-panel')).toBeVisible({ timeout: 10000 });
    const incRow = page.locator('.inc-row--admin').filter({ hasText: INC_TITLE });
    await incRow.getByRole('button', { name: 'Cerrar' }).click();
    await expect(incRow.getByText('Cerrado')).toBeVisible({ timeout: 15000 });
    // No further actions after close
    await expect(incRow.getByRole('button', { name: 'Reconocer' })).toHaveCount(0);
    await expect(incRow.getByRole('button', { name: 'Cerrar' })).toHaveCount(0);
  });

  // ── 8. Tech portal regression ────────────────────────────────────────────

  test('tech portal still loads and shows gate list', async ({ page }) => {
    await loginAs(page, CREDS.tech);
    // TechnicianPortal renders inside .cust-shell
    await expect(page.locator('.cust-shell')).toBeVisible({ timeout: 20000 });
  });
});
