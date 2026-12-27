// ─── Axis Derivation Tests ───────────────────────────────────────────────────

import { describe, it, expect } from 'vitest';
import { deriveAxesFromDossier } from '../../src/engine/axis-derivation.js';

describe('Axis Derivation', () => {
  describe('deriveAxesFromDossier', () => {
    it('returns exactly three axes', () => {
      const dossier = {
        id: 'd1',
        case_id: 'c1',
        facts: 'Contratto di vendita tra parti.',
        issues: "Controversia sull'adempimento.",
        timeline: 'Il 01/01/2023 contratto. Il 15/01/2023 inadempimento.',
        finalized: true,
      };

      const axes = deriveAxesFromDossier(dossier);
      expect(axes).toHaveLength(3);
      expect(axes.map((a) => a.kind)).toEqual(['judge', 'opposing', 'procedural']);
    });

    it('derives measured judge by default for simple facts', () => {
      const dossier = {
        id: 'd1',
        case_id: 'c1',
        facts: 'Contratto di vendita tra due società. Una parte non ha consegnato la merce.',
        issues: 'Responsabilità contrattuale.',
        timeline: '01/01/2023 contratto. 01/03/2023 sollecito. 01/04/2023 domanda giudiziale.',
        finalized: true,
      };

      const axes = deriveAxesFromDossier(dossier);
      const judge = axes.find((a) => a.kind === 'judge')!;
      expect(judge.derived_value).toBeDefined();
      expect(judge.effective_value).toBe(judge.derived_value);
      expect(judge.user_override).toBe(false);
    });

    it('derives aggressive opposing for complex evidence cases', () => {
      const dossier = {
        id: 'd1',
        case_id: 'c1',
        facts:
          'Contratto complesso con 15 clausole, garanzie, cauzioni e condizioni sospensive. Documentazione tecnica estesa.',
        issues: 'Controversia su più fronti: adempimento, responsabilità, danni.',
        timeline:
          '01/01/2023 accordo preliminare. 15/02/2023 contratto definitivo. 01/03/2023 prima consegna. 15/03/2023 difformità. 01/04/2023 seconda consegna. 15/04/2023 reclamo. 01/05/2023 perizia. 15/05/2023 controperizia. 01/06/2023 sollecito. 15/06/2023 citazione.',
        finalized: true,
      };

      const axes = deriveAxesFromDossier(dossier);
      const opposing = axes.find((a) => a.kind === 'opposing')!;
      expect(opposing.derived_value).toBe('aggressive');
      expect(opposing.label).toBe('Aggressive Opponent');
    });

    it('derives procedural opposing for ambiguous disputes', () => {
      const dossier = {
        id: 'd1',
        case_id: 'c1',
        facts: 'Contratto. Incertezza su termini di consegna. Contestazione sulla forma.',
        issues: 'Controversia, litigio, disputa su adempimento e nullità.',
        timeline: '01/01/2023 contratto. 01/06/2023 citazione.',
        finalized: true,
      };

      const axes = deriveAxesFromDossier(dossier);
      const opposing = axes.find((a) => a.kind === 'opposing')!;
      expect(opposing.derived_value).toBe('procedural');
      expect(opposing.label).toBe('Procedural Opponent');
    });

    it('derives strict procedural for complex timelines', () => {
      const dossier = {
        id: 'd1',
        case_id: 'c1',
        facts: 'Contratto di appalto.',
        issues: "ai sensi dell'art. 1655 c.c. secondo l'interpretazione della Cassazione.",
        timeline:
          "Il 01/01/2023 accordo. Nel corso del 2023 lavori. Il giorno 15/03/2023 sospensions. Successivamente ripresa. Precedentemente non comunicata. L'anno 2024 concluso.",
        finalized: true,
      };

      const axes = deriveAxesFromDossier(dossier);
      const procedural = axes.find((a) => a.kind === 'procedural')!;
      expect(procedural.derived_value).toBe('strict');
      expect(procedural.label).toBe('Strict Procedure');
    });

    it('derives streamlined procedure for simple cases', () => {
      const dossier = {
        id: 'd1',
        case_id: 'c1',
        facts: 'Contratto semplice. Pagamento non effettuato.',
        issues: 'Adempimento obbligazione pecuniaria.',
        timeline: '01/01/2023 contratto. 01/06/2023 domanda.',
        finalized: true,
      };

      const axes = deriveAxesFromDossier(dossier);
      const procedural = axes.find((a) => a.kind === 'procedural')!;
      expect(procedural.derived_value).toBe('streamlined');
      expect(procedural.label).toBe('Streamlined Procedure');
    });

    it('includes prompt fragments for each axis', () => {
      const dossier = {
        id: 'd1',
        case_id: 'c1',
        facts: 'Test facts.',
        issues: 'Test issues.',
        timeline: 'Test timeline.',
        finalized: true,
      };

      const axes = deriveAxesFromDossier(dossier);
      for (const axis of axes) {
        expect(axis.prompt_fragment).toBeDefined();
        expect(axis.prompt_fragment.length).toBeGreaterThan(10);
      }
    });
  });
});
