import { describe, expect, it } from 'vitest';
import {
  classifyDispositivo,
  classifyDispositivoRevision4,
  outcomeForRole,
} from '../../src/engine/outcome-classifier.js';
import type { CaseRole } from '../../src/types/domain.js';

type Label = 'favourable' | 'partial' | 'unfavourable';

/** Each row: dispositivo, label for the claimant or accusation side, label for the defence side. */
const civil: Array<[string, Label, Label]> = [
  [
    'Il Tribunale accoglie la domanda e condanna il convenuto al pagamento di euro 10.000.',
    'favourable',
    'unfavourable',
  ],
  ['Rigetta la domanda e condanna l’attore alle spese di lite.', 'unfavourable', 'favourable'],
  ['Respinge il ricorso.', 'unfavourable', 'favourable'],
  ['Rigetta la domanda di risarcimento del danno.', 'unfavourable', 'favourable'],
  ['Non è accertato alcun danno.', 'unfavourable', 'favourable'],
  [
    'Il convenuto è condannato al risarcimento in favore dell’attore.',
    'favourable',
    'unfavourable',
  ],
  ['Accoglie parzialmente la domanda.', 'partial', 'partial'],
  ['Accoglie la domanda; rigetta ogni altra domanda.', 'favourable', 'unfavourable'],
  ['Dichiara inammissibile la domanda.', 'unfavourable', 'favourable'],
  ['Accoglimento della domanda.', 'favourable', 'unfavourable'],
  ['Compensa le spese.', 'partial', 'partial'],
  [
    'Condanna in favore dell’attore il convenuto al pagamento di euro 5.000.',
    'favourable',
    'unfavourable',
  ],
  [
    'Rigetta la domanda. L’attore, in quanto soccombente, è condannato alle spese.',
    'unfavourable',
    'favourable',
  ],
  ['Parte attrice, soccombente, va condannata alle spese.', 'unfavourable', 'favourable'],
];

const penal: Array<[string, Label, Label]> = [
  [
    'Dichiara l’imputato colpevole e lo condanna alla pena di anni due di reclusione.',
    'favourable',
    'unfavourable',
  ],
  ['Assolve l’imputato perché il fatto non sussiste.', 'unfavourable', 'favourable'],
  ['Dichiara non doversi procedere per intervenuta prescrizione.', 'unfavourable', 'favourable'],
  ['Non luogo a procedere.', 'unfavourable', 'favourable'],
  ['Esclude la responsabilità dell’imputato.', 'unfavourable', 'favourable'],
  ['Condanna l’imputato per il capo A e lo assolve dal capo B.', 'partial', 'partial'],
  ['Assoluzione dell’imputato.', 'unfavourable', 'favourable'],
];

/** Phrasings revision 3 misread; each row: dispositivo, label for the claim. */
const phrasings: Array<[string, Label]> = [
  [
    'Accoglie la domanda proposta dall’attore e, per l’effetto, è condannato il convenuto al pagamento di euro 3.000.',
    'favourable',
  ],
  ['Rigetta la domanda. Condanna alle spese di lite a carico dell’attore.', 'unfavourable'],
  [
    'Accoglie la domanda e condanna Caio Mevio a corrispondere all’attrice euro 5.000.',
    'favourable',
  ],
  ['Rigetta la domanda e condanna, altresì, l’attore alla rifusione delle spese.', 'unfavourable'],
  [
    'Rigetta la domanda. L’attore, ai sensi dell’art. 91 c.p.c., è condannato alle spese.',
    'unfavourable',
  ],
  [
    'Ogni contraria istanza ed eccezione rigettata, accoglie la domanda e condanna il convenuto al pagamento.',
    'favourable',
  ],
  [
    'Rigetta l’eccezione di prescrizione sollevata dal convenuto e accoglie la domanda.',
    'favourable',
  ],
  ['Rigetta l’eccezione di prescrizione … e accoglie la domanda.', 'favourable'],
  ['Condanna Alfa s.r.l., in persona del legale rappresentante, al pagamento.', 'favourable'],
  ['Rigetta la domanda. Il convenuto è condannato a corrispondere all’attore le spese.', 'partial'],
];

/** Phrasings revision 4 misread: the injured party after "da" is not the party ordered. */
const agentPhrasings: Array<[string, Label]> = [
  [
    'L’imputato è condannato alla pena di anni due e al risarcimento del danno patito dalla parte civile.',
    'favourable',
  ],
  ['Il convenuto è condannato a risarcire il danno subito dall’attore.', 'favourable'],
  [
    'Condanna Alfa S.r.l. a risarcire il danno subito dall’attore, liquidato in euro 10.000.',
    'favourable',
  ],
  ['Il convenuto è condannato a pagare l’attore.', 'favourable'],
  [
    'Accoglie la domanda. La convenuta è condannata al pagamento delle spese di lite sostenute dall’attrice.',
    'favourable',
  ],
  [
    'Accoglie la domanda dell’attore e, per l’effetto, è condannato il convenuto al pagamento.',
    'favourable',
  ],
];

function labelFor(dispositivo: string, role: CaseRole): Label {
  return outcomeForRole(classifyDispositivo(dispositivo), role);
}

describe('dispositivo outcome labels relative to the user side', () => {
  it.each(civil)('civil %j: attore %s, convenuto %s', (dispositivo, claimant, defendant) => {
    expect(labelFor(dispositivo, 'attore')).toBe(claimant);
    expect(labelFor(dispositivo, 'attore_civile')).toBe(claimant);
    expect(labelFor(dispositivo, 'resistente')).toBe(defendant);
  });

  it.each(penal)('penal %j: accusation %s, defence %s', (dispositivo, accusation, defence) => {
    expect(labelFor(dispositivo, 'pubblico_accusato')).toBe(accusation);
    expect(labelFor(dispositivo, 'parte_civile')).toBe(accusation);
    expect(labelFor(dispositivo, 'difesa')).toBe(defence);
  });

  it.each(phrasings)('labels the claim in %j as %s', (dispositivo, claim) => {
    expect(classifyDispositivo(dispositivo)).toBe(claim);
  });

  it.each(agentPhrasings)('labels the claim in %j as %s', (dispositivo, claim) => {
    expect(classifyDispositivo(dispositivo)).toBe(claim);
  });

  it('keeps the revision-4 labels for replay', () => {
    expect(classifyDispositivoRevision4('Il convenuto è condannato a pagare l’attore.')).toBe(
      'unfavourable',
    );
  });

  it('does not read an adverb as an acquittal', () => {
    expect(classifyDispositivo('Accoglie la domanda, assolutamente fondata.')).toBe('favourable');
  });
});
