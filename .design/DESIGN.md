# ThoughtStream

Minimal and distraction-free.

## Overview

ThoughtStream is a minimal design system for personal blogs and newsletters. It uses wide margins and padding, a warm neutral palette that stays behind the content, and serif headings. Reading flow and typographic clarity come before ornament.

## How Legal Council uses it

This file is the original light specification. Legal Council applies it as a dark theme. The code is the source of truth: [`tailwind.config.js`](../legal-council/gui/tailwind.config.js) and [`index.css`](../legal-council/gui/src/index.css).

| Token | This specification | Legal Council |
|-------|--------------------|---------------|
| Background | `#FAFAF9` | `#11110F` |
| Surface | `#F5F5F4` | `#1C1A18` |
| Surface Raised | `#EFEDEB` | `#292623` |
| Border | `#E7E5E4` | `#3C3834` |
| Border Strong | `#A8A29E` | `#57534E` |
| Text Primary | `#1C1917` | `#F5F5F4` |
| Text Muted | `#A8A29E` | `#A8A29E` |
| Focus | `#78716C` | `#C4BDB5` |
| Success | `#65A30D` | `#A3D977` |
| Warning | `#CA8A04` | `#F4C26B` |
| Error | `#DC2626` | `#FF8B80` |

The fonts, the heading and body text sizes, the square corners and the flat style without shadows are unchanged. Primary buttons keep `#78716C`. The focus ring is `0 0 0 2px #11110F, 0 0 0 4px #C4BDB5`. The result looks like this:

![The courtroom view in the dark theme](../docs/images/courtroom.png)

## Colors

### Brand palette

| Token     | Hex       | Role                                      |
|-----------|-----------|--------------------------------------------|
| Primary   | `#78716C` | Stone, used for UI elements, links, icons  |
| Secondary | `#A8A29E` | Sage, used for accents and dividers        |
| Tertiary  | `#1C1917` | Warm Black, used for emphasis and strong headings |

### Surface palette

| Token          | Hex       | Role                                   |
|----------------|-----------|----------------------------------------|
| Background     | `#FAFAF9` | Warm white page background             |
| Surface        | `#F5F5F4` | Card and section backgrounds           |
| Surface Raised | `#EFEDEB` | Hover states, subtle callout blocks    |

### Content palette

| Token          | Hex       | Role                                  |
|----------------|-----------|---------------------------------------|
| Text Primary   | `#1C1917` | Body copy, headings                   |
| Text Secondary | `#57534E` | Bylines, metadata, captions           |
| Text Tertiary  | `#A8A29E` | Placeholders, disabled labels         |

### Border palette

| Token         | Hex       |
|---------------|-----------|
| Border Subtle | `#E7E5E4` |
| Border Medium | `#D6D3D1` |
| Border Strong | `#A8A29E` |

### Semantic colors

| Token   | Hex       |
|---------|-----------|
| Success | `#65A30D` |
| Warning | `#CA8A04` |
| Error   | `#DC2626` |
| Info    | `#78716C` |

## Typography

### Font stack

| Role             | Font                                              |
|------------------|---------------------------------------------------|
| Display/Headings | Libre Baskerville, Georgia, 'Times New Roman', serif |
| UI/Body          | Inter, -apple-system, 'Segoe UI', Helvetica, sans-serif |
| Mono/Code        | Source Code Pro, 'Fira Code', Consolas, monospace |

### Type scale

| Level        | Font              | Size   | Weight | Line Height | Letter Spacing | Usage                        |
|--------------|-------------------|--------|--------|-------------|----------------|------------------------------|
| Display      | Libre Baskerville | 40px   | 700    | 1.2         | -0.02em        | Hero article titles          |
| Headline     | Libre Baskerville | 30px   | 700    | 1.3         | -0.015em       | Post titles                  |
| Subhead      | Libre Baskerville | 22px   | 400    | 1.4         | -0.01em        | Section headings             |
| Body Large   | Inter             | 20px   | 400    | 1.75        | 0              | Featured paragraph, lede     |
| Body         | Inter             | 17px   | 400    | 1.8         | 0              | Default reading text         |
| Body Small   | Inter             | 15px   | 400    | 1.7         | 0              | Sidebar text, footnotes      |
| Caption      | Inter             | 13px   | 400    | 1.5         | 0.01em         | Image captions, dates        |
| Overline     | Inter             | 11px   | 600    | 1.4         | 0.08em         | Category labels              |
| Code         | Source Code Pro   | 15px   | 400    | 1.7         | 0              | Inline code, code blocks     |

## Spacing

| Property                    | Value   |
|-----------------------------|---------|
| Base unit                   | 12px    |
| Scale                       | 12, 24, 36, 48, 60, 72, 96, 120 |
| Component padding, small    | 12px    |
| Component padding, medium   | 24px    |
| Component padding, large    | 48px    |
| Section spacing, mobile     | 60px    |
| Section spacing, tablet     | 84px    |
| Section spacing, desktop    | 120px   |

## Border radius

| Token  | Value  | Usage                            |
|--------|--------|----------------------------------|
| None   | 0px    | All elements, default            |
| Small  | 0px    | Not used                         |
| Medium | 0px    | Not used                         |
| Large  | 0px    | Not used                         |
| XL     | 0px    | Not used                         |
| Full   | 9999px | Avatars only                     |

All interactive and container elements use square corners (0px radius). Only avatars use full rounding.

## Shadows

ThoughtStream is flat. It uses no shadows and separates elements only with borders and white space.

| Level   | CSS Value | Usage                           |
|---------|-----------|---------------------------------|
| Subtle  | `none`    | Not used                        |
| Medium  | `none`    | Not used                        |
| Large   | `none`    | Not used                        |
| Overlay | `none`    | Not used                        |

The keyboard focus indicator uses the focus ring `0 0 0 2px #FAFAF9, 0 0 0 4px #78716C`.

## Components

### Buttons

**Primary**
- Background: `#78716C`
- Text: `#FAFAF9`
- Border: `1px solid #78716C`
- Padding: 12px 24px
- Font: Inter, 15px, weight 600
- Radius: 0px
- Hover: Background `#57534E`
- Active: Background `#44403C`

**Secondary**
- Background: transparent
- Text: `#78716C`
- Border: `1px solid #D6D3D1`
- Padding: 12px 24px
- Font: Inter, 15px, weight 600
- Radius: 0px
- Hover: Background `#F5F5F4`
- Active: Background `#E7E5E4`

**Ghost**
- Background: transparent
- Text: `#78716C`
- Border: none
- Padding: 12px 24px
- Font: Inter, 15px, weight 600
- Radius: 0px
- Hover: Background `#F5F5F4`
- Active: Background `#E7E5E4`

**Destructive**
- Background: `#DC2626`
- Text: `#FAFAF9`
- Border: `1px solid #DC2626`
- Padding: 12px 24px
- Font: Inter, 15px, weight 600
- Radius: 0px
- Hover: Background `#B91C1C`
- Active: Background `#991B1B`

**Sizes:** Small 8px 16px / 13px, Medium 12px 24px / 15px, Large 16px 36px / 17px

**Disabled:** Opacity 0.4, cursor not-allowed, no hover change.

### Cards

**Default**
- Background: `#FAFAF9`
- Border: `1px solid #E7E5E4`
- Radius: 0px
- Padding: 36px
- Shadow: none
- Hover: Border `#D6D3D1`

**Elevated**
- Background: `#F5F5F4`
- Border: `1px solid #D6D3D1`
- Radius: 0px
- Padding: 36px
- Shadow: none

### Inputs

**Text Input**
- Height: 48px
- Background: `#FAFAF9`
- Border: `1px solid #D6D3D1`
- Radius: 0px
- Padding: 12px 16px
- Font: Inter, 15px, weight 400
- Text color: `#1C1917`
- Placeholder color: `#A8A29E`
- Focus: Border `#78716C`, ring `0 0 0 2px #FAFAF9, 0 0 0 4px #78716C`
- Error: Border `#DC2626`
- Disabled: Background `#F5F5F4`, opacity 0.5

**Label:** Inter, 13px, weight 600, color `#57534E`, margin-bottom 8px.

**Helper Text:** Inter, 13px, weight 400, color `#A8A29E`, margin-top 6px. Error helper color `#DC2626`.

### Chips

**Filter Chip**
- Background: transparent
- Border: `1px solid #D6D3D1`
- Radius: 0px
- Padding: 6px 14px
- Font: Inter, 13px, weight 500
- Text: `#57534E`
- Selected: Background `#78716C`, text `#FAFAF9`, border `#78716C`

**Status Chip**
- Padding: 4px 12px
- Font: Inter, 11px, weight 600, uppercase
- Radius: 0px
- Success: Background `#F0FDF4`, text `#65A30D`, border `1px solid #BBF7D0`
- Warning: Background `#FEFCE8`, text `#CA8A04`, border `1px solid #FEF08A`
- Error: Background `#FEF2F2`, text `#DC2626`, border `1px solid #FECACA`

### Lists

**Default List Item**
- Padding: 16px 0
- Border bottom: `1px solid #E7E5E4`
- Font: Inter, 15px, weight 400
- Text: `#1C1917`
- Secondary text: `#A8A29E`, 13px
- Hover: Background `#F5F5F4`
- Active: Background `#EFEDEB`
- Leading element: 20px icon, color `#78716C`

### Checkboxes

- Size: 18px
- Border: `1.5px solid #D6D3D1`
- Radius: 0px
- Background: `#FAFAF9`
- Checked: Background `#78716C`, border `#78716C`, checkmark `#FAFAF9`
- Indeterminate: Background `#78716C`, dash `#FAFAF9`
- Hover: Border `#78716C`
- Focus: Ring `0 0 0 2px #FAFAF9, 0 0 0 4px #78716C`
- Disabled: Opacity 0.4
- Label: Inter, 15px, weight 400, margin-left 10px

### Radio buttons

- Size: 18px
- Border: `1.5px solid #D6D3D1`
- Radius: 9999px
- Background: `#FAFAF9`
- Selected: Border `#78716C`, inner dot `#78716C` (8px)
- Hover: Border `#78716C`
- Focus: Ring `0 0 0 2px #FAFAF9, 0 0 0 4px #78716C`
- Disabled: Opacity 0.4
- Label: Inter, 15px, weight 400, margin-left 10px

### Tooltips

- Background: `#1C1917`
- Text: `#FAFAF9`
- Font: Inter, 13px, weight 500
- Padding: 8px 14px
- Radius: 0px
- Max width: 240px
- Arrow: 6px, same background
- Delay: 300ms enter, 0ms leave
- Shadow: none

## Do's and don'ts

1. **Do** use generous margins and padding.
2. **Do** keep headlines in Libre Baskerville. Never use it for UI labels.
3. **Do** use `#E7E5E4` hairline borders to separate sections instead of shadows or color blocks.
4. **Don't** add decorative elements, gradients, or illustrations that compete with the text.
5. **Don't** use more than two font weights on a single screen.
6. **Do** set body text at 17px or above with 1.8 line height for comfortable long-form reading.
7. **Don't** use color alone to convey meaning. Pair it with text or icons for accessibility.
8. **Do** cap body text at a content width of 680px to keep lines readable.
9. **Don't** use rounded corners. Keep corners square.
10. **Do** align all vertical spacing to the 12px base unit.
