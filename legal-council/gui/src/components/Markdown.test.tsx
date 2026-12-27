// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import Markdown from './Markdown';

afterEach(() => cleanup());

describe('Markdown', () => {
  it('renders bold, italic and code as elements, not as raw markers', () => {
    const { container } = render(<Markdown text={'**Nomina** il *CTU* con `art. 191`'} />);
    expect(container.querySelector('strong')?.textContent).toBe('Nomina');
    expect(container.querySelector('em')?.textContent).toBe('CTU');
    expect(container.querySelector('code')?.textContent).toBe('art. 191');
    expect(container.textContent).not.toContain('*');
  });

  it('renders bullet lists', () => {
    const { container } = render(<Markdown text={'- uno\n- due\n* tre'} />);
    expect([...container.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      'uno',
      'due',
      'tre',
    ]);
  });

  it('keeps single line breaks inside a paragraph and splits paragraphs on blank lines', () => {
    const { container } = render(<Markdown text={'TRIBUNALE\nSezione I\n\nR.G. 4521/2024'} />);
    expect(container.querySelectorAll('p')).toHaveLength(2);
    expect(container.querySelectorAll('br')).toHaveLength(1);
  });

  it('renders headings without creating document headings', () => {
    const { container } = render(<Markdown text={'## P.Q.M.'} />);
    expect(container.querySelector('h1,h2,h3,h4,h5,h6')).toBeNull();
    expect(container.textContent).toBe('P.Q.M.');
  });

  it('never turns markup in the text into elements', () => {
    const { container } = render(
      <Markdown text={'<img src=x onerror=alert(1)> <script>alert(1)</script>'} />,
    );
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(container.textContent).toContain('<script>');
  });

  it('leaves stray asterisks alone', () => {
    const { container } = render(<Markdown text={'2 * 3 = 6'} />);
    expect(container.textContent).toBe('2 * 3 = 6');
    expect(container.querySelector('em')).toBeNull();
  });
});
