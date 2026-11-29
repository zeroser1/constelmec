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

// QA-03: strict guard — both vars must be set AND must point to DEV, never production
const SUPABASE_URL      = process.env.VITE_SUPABASE_URL      ?? '';
const SUPABASE_ANON_KEY = process.env.VITE_SUPABASE_ANON_KEY ?? '';
if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  throw new Error('VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY must be set in .env.local');
}
if (!SUPABASE_URL.includes('aohagfdnfsvsvdyeicjo')) {
  throw new Error(`Suite must run against DEV (aohagfdnfsvsvdyeicjo). Got: ${SUPABASE_URL}`);
}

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

    // QA-05: select by actual option value, not positional index
    const gateVal = await page.locator('.inc-form select option:not([value=""])').first().getAttribute('value');
    expect(gateVal).toBeTruthy();
    await page.locator('.inc-form select').selectOption(gateVal!);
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
      // QA-05: select by actual option value, not positional index
      const gateVal = await page.locator('.inc-form select option:not([value=""])').first().getAttribute('value');
      expect(gateVal).toBeTruthy();
      await page.locator('.inc-form select').selectOption(gateVal!);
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
    // QA-02: check for the specific incident notification — body = v_incident.title in the RPC
    await expect(page.locator('.notif-body').filter({ hasText: INC_TITLE })).toBeVisible({ timeout: 40000 });
    await expect(page.locator('.notif-group-label').filter({ hasText: 'Sin leer' })).toBeVisible();

    // Mark all as read
    await page.getByRole('button', { name: 'Marcar todas como leídas' }).click();
    await expect(page.locator('.notif-group-label').filter({ hasText: 'Sin leer' })).not.toBeVisible({ timeout: 10000 });
    // Notification moves to "Leídas"
    await expect(page.locator('.notif-group-label').filter({ hasText: 'Leídas' })).toBeVisible({ timeout: 5000 });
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
    // QA-04: Avisos nav item must still work after incidents feature added (regression)
    await expect(page.getByRole('button', { name: 'Avisos' })).toBeVisible();
  });

  // ── 9. True RPC-level idempotency ────────────────────────────────────────

  test('true idempotency: same RPC key returns same incident ID, no duplicate', async () => {
    // QA-01: test at the RPC level, not UI level.
    // Uses the same p_idempotency_key twice → ON CONFLICT DO NOTHING → same ID returned.
    const { createClient } = await import('@supabase/supabase-js');
    const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

    const { data: authData, error: authErr } = await sb.auth.signInWithPassword({
      email: CREDS.customer.email, password: CREDS.customer.pass,
    });
    expect(authErr).toBeNull();
    expect(authData.session).not.toBeNull();

    const { data: membership, error: memErr } = await sb
      .from('memberships').select('company_id')
      .eq('user_id', authData.session!.user.id).eq('active', true).single();
    expect(memErr).toBeNull();

    const { data: gate, error: gateErr } = await sb
      .from('gates').select('id')
      .eq('company_id', membership!.company_id).eq('active', true).limit(1).single();
    expect(gateErr).toBeNull();

    // Generate key once — reuse it for the second call
    const idemBase = TS.toString(16).padStart(12, '0');
    const fixedKey = `${idemBase.slice(0,8)}-${idemBase.slice(8)}-4000-a000-0000deadbeef`;
    const args = {
      p_company_id:      membership!.company_id,
      p_gate_id:         gate!.id,
      p_title:           `Idem-RPC ${TS}`,
      p_description:     'Test idempotencia directa RPC. Favor ignorar.',
      p_idempotency_key: fixedKey,
    };

    const { data: id1, error: err1 } = await sb.rpc('customer_create_incident', args);
    const { data: id2, error: err2 } = await sb.rpc('customer_create_incident', args); // same key

    expect(err1).toBeNull();
    expect(err2).toBeNull();
    expect(typeof id1).toBe('string');
    expect(id1).toEqual(id2); // idempotency: same key → same incident returned

    await sb.auth.signOut();
  });

  // ── 10b. Same key, different payload → strict rejection ─────────────────

  test('idempotency: same key with different payload is rejected with error 22023', async () => {
    // ChatGPT item 7: the RPC enforces strict idempotency — same key + different data
    // raises ERRCODE 22023, not silently returns the original. This prevents payload-
    // substitution attacks while still allowing safe retries of identical requests.
    const { createClient } = await import('@supabase/supabase-js');
    const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

    const { data: authData, error: authErr } = await sb.auth.signInWithPassword({
      email: CREDS.customer.email, password: CREDS.customer.pass,
    });
    expect(authErr).toBeNull();
    expect(authData.session).not.toBeNull();

    const { data: membership, error: memErr } = await sb
      .from('memberships').select('company_id')
      .eq('user_id', authData.session!.user.id).eq('active', true).single();
    expect(memErr).toBeNull();
    const { data: gate, error: gateErr } = await sb
      .from('gates').select('id')
      .eq('company_id', membership!.company_id).eq('active', true).limit(1).single();
    expect(gateErr).toBeNull();

    // Use a unique key per run (different from test 11's key)
    const idemBase = (TS + 1).toString(16).padStart(12, '0');
    const fixedKey = `${idemBase.slice(0,8)}-${idemBase.slice(8)}-4000-b000-0000deadbeef`;
    const baseArgs = {
      p_company_id:      membership!.company_id,
      p_gate_id:         gate!.id,
      p_idempotency_key: fixedKey,
    };

    // First call: creates the incident with title A
    const { data: id1, error: err1 } = await sb.rpc('customer_create_incident', {
      ...baseArgs,
      p_title:       `Idem-payload-A ${TS}`,
      p_description: 'Primera descripción. Favor ignorar.',
    });
    // Second call: same key, different title B — RPC must REJECT with 22023
    const { data: id2, error: err2 } = await sb.rpc('customer_create_incident', {
      ...baseArgs,
      p_title:       `Idem-payload-B ${TS}`,
      p_description: 'Segunda descripción diferente. Favor ignorar.',
    });

    expect(err1).toBeNull();
    expect(typeof id1).toBe('string'); // first call created an incident

    // Strict idempotency: same key + different payload → error, not silent acceptance
    expect(err2).not.toBeNull();
    expect(err2?.code).toBe('22023');
    expect(err2?.message).toContain('datos distintos');
    expect(id2).toBeNull(); // no incident returned on rejection

    await sb.auth.signOut();
  });
});
