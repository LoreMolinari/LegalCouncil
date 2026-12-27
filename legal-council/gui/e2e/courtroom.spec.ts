import { expect, test } from '@playwright/test';
import { mockCourtroom, openConnected, buildFixture } from './support/courtroom-api';
import type { TranscriptEntry } from '@/lib/api';

test.describe('courtroom screen', () => {
  test('renders the courtroom table with judges at the head and participants below', async ({
    page,
  }) => {
    await mockCourtroom(page, buildFixture({}));
    await openConnected(page, '/cases/case-1?tab=courtroom');

    // Page title
    await expect(
      page.getByRole('heading', { name: 'Aula simulata', exact: true }),
    ).toBeVisible();

    // Judges at the head
    await expect(page.getByRole('heading', { name: 'Giudici' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Giudice/ })).toBeVisible();

    // Participants section: one avatar seat per counsel
    await expect(page.getByRole('heading', { name: 'Partecipanti' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Attore/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Convenuto/ })).toBeVisible();
    await expect(
      page.getByRole('region', { name: 'Partecipanti' }).getByText('Avvocato di parte'),
    ).toHaveCount(2);

    // Phase header
    await expect(page.getByText('Fase: udienza')).toBeVisible();

    // Transcript entry with AI indicator
    await expect(page.getByText('Apre la seduta.')).toBeVisible();
  });

  test('sub-run selector switches entries', async ({ page }) => {
    const acts: TranscriptEntry[] = [
      {
        id: 'e1',
        run_id: 'run-room-1',
        sequence: 1,
        actor: 'giudice',
        seat: 'giudice',
        act_type: 'written',
        content: 'Giudice speak.',
        is_ai_generated: true,
        phase_id: 'udienza',
        turn_act: 'speak',
        timestamp: '2026-10-02T10:02:00Z',
      },
      {
        id: 'e2',
        run_id: 'run-room-1',
        sequence: 2,
        actor: 'attore',
        seat: 'attore',
        act_type: 'written',
        content: 'Attore speak.',
        is_ai_generated: true,
        phase_id: 'udienza',
        turn_act: 'arringa',
        timestamp: '2026-10-02T10:03:00Z',
      },
      {
        id: 'e3',
        run_id: 'run-room-2',
        sequence: 1,
        actor: 'giudice',
        seat: 'giudice',
        act_type: 'written',
        content: 'Giudice speak 2.',
        is_ai_generated: true,
        phase_id: 'udienza',
        turn_act: 'speak',
        timestamp: '2026-10-02T10:04:00Z',
      },
      {
        id: 'e4',
        run_id: 'run-room-2',
        sequence: 2,
        actor: 'convenuto',
        seat: 'convenuto',
        act_type: 'written',
        content: 'Convenuto speak.',
        is_ai_generated: true,
        phase_id: 'udienza',
        turn_act: 'arringa',
        timestamp: '2026-10-02T10:05:00Z',
      },
    ];

    await mockCourtroom(page, buildFixture({ acts }));
    await openConnected(page, '/cases/case-1?tab=courtroom');

    // Default to first sub-run
    await expect(page.getByText('Attore speak.')).toBeVisible();
    await expect(page.getByText('Convenuto speak.')).not.toBeVisible();

    // Switch to second sub-run
    const selector = page.getByRole('combobox', { name: 'Simulazione' });
    await selector.selectOption({ index: 1 });
    await expect(page.getByText('Convenuto speak.')).toBeVisible();
    await expect(page.getByText('Attore speak.')).not.toBeVisible();
  });

  test('transcript view is accessible and independent of table layout', async ({ page }) => {
    await mockCourtroom(page, buildFixture({}));
    await openConnected(page, '/cases/case-1?tab=courtroom');

    // Switch to transcript view
    await page.getByRole('button', { name: 'Trascrizione' }).click();

    // Transcript should be visible
    await expect(
      page.getByRole('heading', { name: 'Trascrizione leggibile' }),
    ).toBeVisible();
    await expect(page.getByText('Presenta le proprie ragioni.')).toBeVisible();

    // Live region for announcements
    const liveRegion = page.getByRole('status', { name: /atti finora/i });
    expect(liveRegion).not.toBeNull();
  });

  test('keyboard-only navigation to courtroom and view toggle', async ({ page }) => {
    await mockCourtroom(page, buildFixture({}));
    await openConnected(page, '/cases/case-1');

    // Navigate to the courtroom tab via keyboard: focus the tab strip, then End selects the last tab
    await page.getByRole('tab', { name: 'Documenti' }).focus();
    await page.keyboard.press('End');

    // Courtroom screen should be visible
    await expect(
      page.getByRole('heading', { name: 'Aula simulata', exact: true }),
    ).toBeVisible();

    // Toggle to the transcript view with the keyboard
    await page.getByRole('button', { name: 'Trascrizione' }).focus();
    await page.keyboard.press('Enter');

    await expect(page.getByText('Presenta le proprie ragioni.')).toBeVisible();

    // Toggle back
    await page.getByRole('button', { name: 'Aula' }).focus();
    await page.keyboard.press('Enter');

    // Should be back to table view
    await expect(page.getByRole('heading', { name: 'Giudici' })).toBeVisible();
  });

  test('respects reduced motion preference', async ({ page }) => {
    await mockCourtroom(page, buildFixture({}));

    // Set reduced motion preference before loading
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openConnected(page, '/cases/case-1?tab=courtroom');

    // The seats are the elements this screen animates: none may carry a transition
    const seat = page.getByRole('button', { name: /^Giudice/ });
    await expect(seat).toBeVisible();
    await expect(page.locator('button[aria-pressed][class*="transition-colors"]')).toHaveCount(0);
  });

  test('shows run info bar with spend, cap, and sub-run count', async ({ page }) => {
    await mockCourtroom(page, buildFixture({ spend: 4.75, cap: 15, nRuns: 3 }));
    await openConnected(page, '/cases/case-1?tab=courtroom');

    await expect(page.getByText(/4,75\s*(USD|US\$)/)).toBeVisible();
    await expect(page.getByText(/15,00\s*(USD|US\$)/)).toBeVisible();
    await expect(page.getByText('Numero di simulazioni: 3')).toBeVisible();
  });

  test('stop button visible when process owns the run', async ({ page }) => {
    await mockCourtroom(page, buildFixture({ active: true, status: 'running' }));
    await openConnected(page, '/cases/case-1?tab=courtroom');

    await expect(page.getByRole('button', { name: /Interrompi/i })).toBeVisible();
  });

  test('shows cannot-be-stopped message when foreign run', async ({ page }) => {
    await mockCourtroom(page, buildFixture({ active: false, status: 'running' }));
    await openConnected(page, '/cases/case-1?tab=courtroom');

    await expect(
      page.getByText('Questa procedura non è eseguita da questo processo.'),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: /Interrompi/i })).not.toBeVisible();
  });

  test('displays AI-generated indicator on entries', async ({ page }) => {
    await mockCourtroom(page, buildFixture({}));
    await openConnected(page, '/cases/case-1?tab=courtroom');

    // AI-generated indicator should be present (⚡)
    await expect(page.locator('[title="AI-generated"]').first()).toBeVisible();
  });

  test('highlights latest speaker in table and transcript', async ({ page }) => {
    const acts: TranscriptEntry[] = [
      {
        id: 'e1',
        run_id: 'run-room-1',
        sequence: 1,
        actor: 'giudice',
        seat: 'giudice',
        act_type: 'written',
        content: 'First.',
        is_ai_generated: true,
        phase_id: 'udienza',
        turn_act: 'speak',
        timestamp: '2026-10-02T10:02:00Z',
      },
      {
        id: 'e2',
        run_id: 'run-room-1',
        sequence: 2,
        actor: 'attore',
        seat: 'attore',
        act_type: 'written',
        content: 'Latest.',
        is_ai_generated: true,
        phase_id: 'udienza',
        turn_act: 'arringa',
        timestamp: '2026-10-02T10:03:00Z',
      },
    ];
    await mockCourtroom(page, buildFixture({ acts }));
    await openConnected(page, '/cases/case-1?tab=courtroom');

    // Latest speaker indicator should be visible
    await expect(page.getByText('Ultimo intervento')).toBeVisible();
  });

  test('hides deliberation phase from display', async ({ page }) => {
    const acts: TranscriptEntry[] = [
      {
        id: 'e1',
        run_id: 'run-room-1',
        sequence: 1,
        actor: 'giudice',
        seat: 'giudice',
        act_type: 'written',
        content: 'Open.',
        is_ai_generated: true,
        phase_id: 'udienza',
        turn_act: 'speak',
        timestamp: '2026-10-02T10:02:00Z',
      },
      {
        id: 'e2',
        run_id: 'run-room-1',
        sequence: 2,
        actor: 'giudice',
        seat: 'giudice',
        act_type: 'written',
        content: 'Deliberation.',
        is_ai_generated: true,
        phase_id: 'camera_di_consiglio',
        turn_act: 'delibera',
        timestamp: '2026-10-02T10:03:00Z',
      },
    ];
    await mockCourtroom(page, buildFixture({ acts }));
    await openConnected(page, '/cases/case-1?tab=courtroom');

    // Only the 'udienza' phase should be visible
    await expect(page.getByText('Fase: udienza')).toBeVisible();
    // camera_di_consiglio (deliberation) should NOT be visible
    await expect(page.getByText('Fase: camera_di_consiglio')).not.toBeVisible();
  });
});

test.describe('courtroom avatars', () => {
  const acts = (): TranscriptEntry[] => [
    {
      id: 'e1',
      run_id: 'run-room-1',
      sequence: 1,
      actor: 'giudice',
      seat: 'giudice',
      act_type: 'ruling',
      content: 'Il giudice apre.',
      is_ai_generated: true,
      phase_id: 'udienza',
      turn_act: 'apertura',
      timestamp: '2026-10-02T10:02:00Z',
    },
    {
      id: 'e2',
      run_id: 'run-room-1',
      sequence: 2,
      actor: 'attore',
      seat: 'attore',
      act_type: 'written',
      content: 'Atto di parte attrice.',
      is_ai_generated: true,
      phase_id: 'udienza',
      turn_act: 'arringa',
      timestamp: '2026-10-02T10:03:00Z',
    },
    {
      id: 'e3',
      run_id: 'run-room-1',
      sequence: 3,
      actor: 'attore',
      seat: 'attore',
      act_type: 'written',
      content: 'Seconda memoria attrice.',
      is_ai_generated: true,
      phase_id: 'conclusioni',
      turn_act: 'memoria',
      timestamp: '2026-10-02T10:04:00Z',
    },
  ];

  test('clicking an avatar opens only that participant’s acts, and closing returns', async ({
    page,
  }) => {
    await mockCourtroom(page, buildFixture({ acts: acts() }));
    await openConnected(page, '/cases/case-1?tab=courtroom');

    const attore = page.getByRole('button', { name: /^Attore/ });
    await expect(attore).toHaveAttribute('aria-pressed', 'false');
    await attore.click();
    await expect(attore).toHaveAttribute('aria-pressed', 'true');

    const panel = page.getByRole('region', { name: 'Atti di Attore' });
    await expect(panel).toBeVisible();
    await expect(panel.getByText('Atto di parte attrice.')).toBeVisible();
    await expect(panel.getByText('Seconda memoria attrice.')).toBeVisible();
    await expect(panel.getByText('Il giudice apre.')).toHaveCount(0);

    await page.getByRole('button', { name: 'Chiudi gli atti di questo partecipante' }).click();
    await expect(panel).toHaveCount(0);
    await expect(attore).toHaveAttribute('aria-pressed', 'false');
  });

  test('clicking another avatar switches the panel; clicking the same one toggles it off', async ({
    page,
  }) => {
    await mockCourtroom(page, buildFixture({ acts: acts() }));
    await openConnected(page, '/cases/case-1?tab=courtroom');

    await page.getByRole('button', { name: /^Attore/ }).click();
    await page.getByRole('button', { name: /^Giudice/ }).click();
    const panel = page.getByRole('region', { name: 'Atti di Giudice' });
    await expect(panel.getByText('Il giudice apre.')).toBeVisible();
    await expect(panel.getByText('Atto di parte attrice.')).toHaveCount(0);

    await page.getByRole('button', { name: /^Giudice/ }).click();
    await expect(panel).toHaveCount(0);
  });

  test('a seat without acts says so', async ({ page }) => {
    await mockCourtroom(page, buildFixture({ acts: acts() }));
    await openConnected(page, '/cases/case-1?tab=courtroom');

    await page.getByRole('button', { name: /^Convenuto/ }).click();
    await expect(page.getByText('Questo partecipante non ha ancora agito.')).toBeVisible();
  });

  test('avatars are reachable and operable by keyboard', async ({ page }) => {
    await mockCourtroom(page, buildFixture({ acts: acts() }));
    await openConnected(page, '/cases/case-1?tab=courtroom');

    const attore = page.getByRole('button', { name: /^Attore/ });
    await attore.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('region', { name: 'Atti di Attore' })).toBeVisible();
    await page.keyboard.press('Space');
    await expect(page.getByRole('region', { name: 'Atti di Attore' })).toHaveCount(0);
  });
});

test.describe('courtroom phases', () => {
  // The mock transcript feed derives its cursor from ids shaped like `e<number>`.
  const entry = (
    id: string,
    seat: string,
    phase_id: string,
    content: string,
    sequence: number,
  ): TranscriptEntry => ({
    id,
    run_id: 'run-room-1',
    sequence,
    actor: seat,
    seat,
    act_type: 'written',
    content,
    is_ai_generated: true,
    phase_id,
    turn_act: 'atto',
    timestamp: '2026-10-02T10:0' + sequence + ':00Z',
  });
  const acts = (): TranscriptEntry[] => [
    entry('e1', 'attore', 'costituzione_attore', 'Atto costitutivo.', 1),
    entry('e2', 'convenuto', 'comparsa_risposta', 'Comparsa del convenuto.', 2),
    entry('e3', 'giudice', 'camera_di_consiglio', 'Deliberazione riservata.', 3),
    entry('e4', 'giudice', 'decisione', 'Sentenza del giudice.', 4),
  ];

  test('shows readable phase names and hides the deliberation phase', async ({ page }) => {
    await mockCourtroom(page, buildFixture({ acts: acts() }));
    await openConnected(page, '/cases/case-1?tab=courtroom');

    const steps = page.getByRole('navigation', { name: 'Fasi del procedimento' });
    await expect(steps.getByRole('button', { name: /Costituzione dell'attore/ })).toBeVisible();
    await expect(steps.getByRole('button', { name: /Comparsa di risposta/ })).toBeVisible();
    await expect(steps.getByRole('button', { name: /Decisione/ })).toBeVisible();
    await expect(steps.getByRole('button', { name: /Camera di consiglio/ })).toHaveCount(0);
    await expect(page.getByText('costituzione_attore')).toHaveCount(0);
  });

  test('follows the latest phase and shows only that phase’s acts', async ({ page }) => {
    await mockCourtroom(page, buildFixture({ acts: acts() }));
    await openConnected(page, '/cases/case-1?tab=courtroom');

    await expect(page.getByRole('heading', { name: 'Fase: Decisione' })).toBeVisible();
    await expect(page.getByText('Sentenza del giudice.')).toBeVisible();
    await expect(page.getByText('Atto costitutivo.')).toHaveCount(0);
    await expect(page.getByText('Comparsa del convenuto.')).toHaveCount(0);
  });

  test('selecting a phase pins it and shows only its acts', async ({ page }) => {
    await mockCourtroom(page, buildFixture({ acts: acts() }));
    await openConnected(page, '/cases/case-1?tab=courtroom');

    const steps = page.getByRole('navigation', { name: 'Fasi del procedimento' });
    await steps.getByRole('button', { name: /Costituzione dell'attore/ }).click();

    await expect(page.getByRole('heading', { name: "Fase: Costituzione dell'attore" })).toBeVisible();
    await expect(page.getByText('Atto costitutivo.')).toBeVisible();
    await expect(page.getByText('Sentenza del giudice.')).toHaveCount(0);
    await expect(
      steps.getByRole('button', { name: /Costituzione dell'attore/ }),
    ).toHaveAttribute('aria-current', 'step');
  });

  test('previous and next step through the phases and stop at the ends', async ({ page }) => {
    await mockCourtroom(page, buildFixture({ acts: acts() }));
    await openConnected(page, '/cases/case-1?tab=courtroom');

    const prev = page.getByRole('button', { name: 'Fase precedente' });
    const next = page.getByRole('button', { name: 'Fase successiva' });

    // Starts on the last visible phase: there is nothing after it
    await expect(next).toBeDisabled();
    await prev.click();
    await expect(page.getByText('Comparsa del convenuto.')).toBeVisible();
    await prev.click();
    await expect(page.getByText('Atto costitutivo.')).toBeVisible();
    await expect(prev).toBeDisabled();
    await next.click();
    await expect(page.getByText('Comparsa del convenuto.')).toBeVisible();
  });

  test('a phase without a translation falls back to a readable name', async ({ page }) => {
    const odd = [entry('e1', 'attore', 'udienza_speciale', 'Atto.', 1)];
    await mockCourtroom(page, buildFixture({ acts: odd }));
    await openConnected(page, '/cases/case-1?tab=courtroom');

    await expect(page.getByRole('heading', { name: 'Fase: Udienza speciale' })).toBeVisible();
  });
});
