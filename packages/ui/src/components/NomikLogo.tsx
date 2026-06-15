import * as React from "react";

/**
 * Nomik logo — washi-tape "N", primary type I1 (magenta diagonal).
 *
 * MUST be inline SVG: the magenta diagonal uses mix-blend-mode:screen, which only
 * blends against the page when the SVG is in the DOM (an <img>/background-image
 * would blend against its own transparent backdrop and look wrong/dull).
 *
 * IDs (grain filter + gradients) are made unique per instance via React.useId so
 * multiple logos on one page don't collide (collisions make the mark vanish).
 *
 * - <NomikMark/>      : icon only (square, bg-agnostic)
 * - <NomikWordmark/>  : mark + "Nomik" in the display font (Montserrat ExtraBold)
 */

export interface NomikMarkProps extends React.SVGProps<SVGSVGElement> {
  /** pixel size (width=height). Default 28. */
  size?: number | string;
  title?: string;
}

export function NomikMark({ size = 28, title = "Nomik", ...rest }: NomikMarkProps) {
  const raw = React.useId();
  const uid = raw.replace(/[:]/g, ""); // useId returns colons; invalid in SVG ids
  const inner = INNER.replace(/__UID__/g, uid);
  return (
    <svg
      width={size}
      height={size}
      viewBox="-62 -62 124 124"
      role="img"
      aria-label={title}
      xmlns="http://www.w3.org/2000/svg"
      dangerouslySetInnerHTML={{ __html: inner }}
      {...rest}
    />
  );
}

export interface NomikWordmarkProps extends React.HTMLAttributes<HTMLSpanElement> {
  /** mark height in px. Wordmark text scales with it. Default 24. */
  size?: number;
}

export function NomikWordmark({ size = 24, className = "", style, ...rest }: NomikWordmarkProps) {
  return (
    <span
      className={className}
      style={{ display: "inline-flex", alignItems: "center", gap: size * 0.34, ...style }}
      {...rest}
    >
      <NomikMark size={size} />
      <span
        // data-wordmark-text marks the text half of the lockup so consumers
        // can hide it via CSS @media (e.g. the rail's 56px mobile strip) and
        // render mark-only. Spec §1 mobile collapse keeps the brand mark
        // visible at every viewport; the wordmark text is the part that
        // doesn't fit when the rail compresses.
        data-wordmark-text=""
        style={{
          fontFamily: "var(--font-display)",
          fontWeight: 800,
          fontSize: size * 0.92,
          letterSpacing: "-0.02em",
          color: "var(--ink-1)",
          lineHeight: 1,
        }}
      >
        Nomik
      </span>
    </span>
  );
}

// --- I1 mark inner markup (teal+purple bars + magenta screen-blend diagonal,
//     paper grain via feTurbulence). __UID__ is replaced per instance. ---
const INNER = `<defs><filter id="grain-__UID__" x="-20%" y="-20%" width="140%" height="140%"><feTurbulence type="fractalNoise" baseFrequency="1.1" numOctaves="2" seed="6" result="n"/><feColorMatrix in="n" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0.32 0" result="na"/><feComposite in="na" in2="SourceGraphic" operator="in" result="gm"/><feMerge><feMergeNode in="SourceGraphic"/><feMergeNode in="gm"/></feMerge></filter><linearGradient id="cy-__UID__" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2dd4bf"/><stop offset="1" stop-color="#0d9488"/></linearGradient><linearGradient id="nv-__UID__" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#818cf8"/><stop offset="1" stop-color="#4338ca"/></linearGradient></defs><g filter="url(#grain-__UID__)"><g transform="translate(-33 0) rotate(-3)"><path d="M -14.0 -50.0 L -8.4 -48.8 L -2.8000000000000007 -51.2 L 2.8000000000000007 -48.8 L 8.399999999999999 -51.2 L 14.0 -48.8 L 14.0 50.0 L 8.399999999999999 51.2 L 2.8000000000000007 48.8 L -2.8000000000000007 51.2 L -8.4 48.8 L -14.0 51.2 Z" fill="url(#cy-__UID__)"/><path d="M -14.0 -8.0 L -8.4 -7.0 L -2.8000000000000007 -9.0 L 2.8000000000000007 -7.0 L 8.399999999999999 -9.0 L 14.0 -7.0 L 14.0 8.0 L 8.399999999999999 9.0 L 2.8000000000000007 7.0 L -2.8000000000000007 9.0 L -8.4 7.0 L -14.0 9.0 Z" fill="#fff" opacity=".18" transform="translate(0 -44.0)"/></g><g transform="translate(33 0) rotate(3)"><path d="M -14.0 -50.0 L -8.4 -48.8 L -2.8000000000000007 -51.2 L 2.8000000000000007 -48.8 L 8.399999999999999 -51.2 L 14.0 -48.8 L 14.0 50.0 L 8.399999999999999 51.2 L 2.8000000000000007 48.8 L -2.8000000000000007 51.2 L -8.4 48.8 L -14.0 51.2 Z" fill="url(#nv-__UID__)"/><path d="M -14.0 -8.0 L -8.4 -7.0 L -2.8000000000000007 -9.0 L 2.8000000000000007 -7.0 L 8.399999999999999 -9.0 L 14.0 -7.0 L 14.0 8.0 L 8.399999999999999 9.0 L 2.8000000000000007 7.0 L -2.8000000000000007 9.0 L -8.4 7.0 L -14.0 9.0 Z" fill="#fff" opacity=".18" transform="translate(0 -44.0)"/></g><g transform="translate(0.0 0.0) rotate(51.84277341263094) scale(1.1964619843521982)" style="mix-blend-mode:screen" opacity="1.0"><path d="M -50.0 -14.0 L -30.0 -12.8 L -10.0 -15.2 L 10.0 -12.8 L 30.0 -15.2 L 50.0 -12.8 L 50.0 14.0 L 30.0 15.2 L 10.0 12.8 L -10.0 15.2 L -30.0 12.8 L -50.0 15.2 Z" fill="#d61f9c"/></g></g>`;


/**
 * NomikWordmarkArtwork — the AUTHORED lockup (mark + 'omik' drawn as paths).
 *
 * Spec brand-source distinguishes:
 *   - NomikWordmark         — mark + 'Nomik' set in the display webfont
 *                              (lightweight, themeable; depends on woff2)
 *   - NomikWordmarkArtwork  — mark + 'omik' letters AUTHORED as SVG paths
 *                              (heavier markup, no font dependency, hi-fi
 *                              rendering for OG images, email, marketing)
 *
 * Source: docs/design/t5-package/brand-source/logo/svg/nomik_wordmark_I1_themeable.svg.
 * The 4 'omik' paths use fill='currentColor' so the artwork themes via CSS
 * color — same component renders correctly on dark canvas AND on cream in
 * light mode (we set color: var(--ink-1) and tokens.css repoints ink-1 per
 * mode). Per-instance unique IDs avoid collisions when multiple wordmarks
 * appear on the same page.
 */
export interface NomikWordmarkArtworkProps extends React.SVGProps<SVGSVGElement> {
  /** Pixel HEIGHT. Width scales from the spec aspect ratio (~3.65:1). Default 32. */
  size?: number;
  title?: string;
}

const ARTWORK_VB = '0 -82.96225166594158 349.02400065272036 95.61751039464454';
const ARTWORK_RATIO = 349.02400065272036 / 95.61751039464454;

export function NomikWordmarkArtwork({
  size = 32,
  title = 'Nomik',
  ...rest
}: NomikWordmarkArtworkProps) {
  const raw = React.useId();
  const uid = raw.replace(/[:]/g, '');
  const inner = WORDMARK_INNER.replace(/__UID__/g, uid);
  return (
    <svg
      width={Math.round(size * ARTWORK_RATIO)}
      height={size}
      viewBox={ARTWORK_VB}
      role='img'
      aria-label={title}
      xmlns='http://www.w3.org/2000/svg'
      style={{ color: 'var(--ink-1)' }}
      dangerouslySetInnerHTML={{ __html: inner }}
      {...rest}
    />
  );
}

// --- Authored wordmark inner markup — sourced from brand-source/logo/svg/
//     nomik_wordmark_I1_themeable.svg. The 4 'omik' letter paths use
//     fill='currentColor' so the artwork follows the wrapping span's color
//     (defaults to var(--ink-1) which tokens.css repoints dark/light).
//     The teal+purple bars + magenta screen-blend diagonal + paper-grain
//     filter all live inside the artwork itself (washi-tape N at the start). ---
const WORDMARK_INNER = `<defs><filter id="grain-__UID__" x="-20%" y="-20%" width="140%" height="140%"><feTurbulence type="fractalNoise" baseFrequency="1.1" numOctaves="2" seed="6" result="n"/><feColorMatrix in="n" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0.32 0" result="na"/><feComposite in="na" in2="SourceGraphic" operator="in" result="gm"/><feMerge><feMergeNode in="SourceGraphic"/><feMergeNode in="gm"/></feMerge></filter><linearGradient id="cy-__UID__" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2dd4bf"/><stop offset="1" stop-color="#0d9488"/></linearGradient><linearGradient id="nv-__UID__" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#818cf8"/><stop offset="1" stop-color="#4338ca"/></linearGradient></defs><g transform="scale(1,-1)"><g transform="scale(0.10043856133891234)"><path d="M333.1039453717754 -8.758725341426404Q243.9636386006644 -8.758725341426404 175.0334126235492 27.275796661608496Q106.10318664643398 63.3103186646434 66.49962063732929 126.59270675265554Q26.896054628224583 189.87509484066769 26.896054628224583 271.5699310452557Q26.896054628224583 353.5864946889226 66.55769703546088 416.6690308108465Q106.21933944269716 479.75156693277034 175.02355439509668 515.4277561522729Q243.8277693474962 551.1039453717755 333.1039453717754 551.1039453717755Q422.3801213960546 551.1039453717755 491.7016725867024 515.4478742181977Q561.0232237773502 479.79180306462 600.1675299463382 416.7443984906544Q639.3118361153263 353.6969939166888 639.3118361153263 271.56625450844956Q639.3118361153263 189.7587253414264 600.2082701062216 126.53452200303491Q561.1047040971168 63.3103186646434 491.667335650301 27.275796661608496Q422.2299672034852 -8.758725341426404 333.1039453717754 -8.758725341426404ZM333.1039453717754 142.41578148710167Q365.551593323217 142.41578148710167 391.13732928679815 157.36380880121396Q416.72306525037936 172.31183611532623 431.82625189681335 201.62177541729892Q446.92943854324733 230.9317147192716 446.92943854324733 271.5565117735072Q446.92943854324733 313.103186646434 431.82625189681335 341.5682852807284Q416.72306525037936 370.0333839150228 391.13732928679815 384.98141122913506Q365.551593323217 399.92943854324733 333.2591047040971 399.92943854324733Q300.96661608497726 399.92943854324733 275.3808801213961 384.98141122913506Q249.7951441578149 370.0333839150228 234.5367981790592 341.5682852807284Q219.2784522003035 313.103186646434 219.2784522003035 271.5565117735072Q219.2784522003035 230.9317147192716 234.5367981790592 201.62177541729892Q249.7951441578149 172.31183611532623 275.35897527448003 157.36380880121396Q300.92280639114523 142.41578148710167 333.1039453717754 142.41578148710167Z" transform="translate(798 0)" fill="currentColor"/><path d="M61.48179059180576 0V542.345220030349H242.34673748103188V390.6206373292868L206.41502276176024 434Q235.86342943854325 492.2761760242792 287.70827010622156 521.6900606980273Q339.55311077389985 551.1039453717755 404.48406676783003 551.1039453717755Q477.41502276176027 551.1039453717755 532.9150227617603 513.7591047040971Q588.4150227617603 476.4142640364188 607.1047040971168 397.2761760242792L545.242033383915 410.448406676783Q573.690440060698 475.6555386949924 632.1213960546282 513.379742033384Q690.5523520485584 551.1039453717755 767.4833080424886 551.1039453717755Q830.4142640364188 551.1039453717755 879.9142640364188 525.7591047040971Q929.4142640364188 500.4142640364188 957.7591047040971 447.1900606980273Q986.1039453717755 393.96585735963583 986.1039453717755 309.8277693474962V0H796.1009104704096V278.8960546282246Q796.1009104704096 337.03338391502274 773.9806525037936 363.34332321699543Q751.8603945371775 389.6532625189681 713.9992412746585 389.6532625189681Q686.551593323217 389.6532625189681 664.9658573596358 376.8603945371775Q643.3801213960546 364.06752655538696 631.0872534142641 337.7575872534143Q618.7943854324734 311.4476479514416 618.7943854324734 268.551593323217V0H428.79135053110775V278.8960546282246Q428.79135053110775 337.03338391502274 407.36077389984825 363.34332321699543Q385.93019726858876 389.6532625189681 346.6896813353566 389.6532625189681Q319.24203338391504 389.6532625189681 297.6562974203339 376.8603945371775Q276.07056145675267 364.06752655538696 263.77769347496206 337.7575872534143Q251.48482549317146 311.4476479514416 251.48482549317146 268.551593323217V0Z" transform="translate(1456 0)" fill="currentColor"/><path d="M61.48179059180576 0V542.345220030349H251.48482549317146V0ZM156.4833080424886 602.1714719271624Q104.10318664643398 602.1714719271624 72.22344461305006 631.1373292867981Q40.34370257966614 660.103186646434 40.34370257966614 702.896813353566Q40.34370257966614 745.690440060698 72.22344461305006 774.6562974203339Q104.10318664643398 803.6221547799696 156.4833080424886 803.6221547799696Q208.86342943854322 803.6221547799696 240.74317147192716 776.3459787556903Q272.6229135053111 749.0698027314112 272.6229135053111 706.2761760242793Q272.6229135053111 661.103186646434 240.89833080424887 631.6373292867981Q209.17374810318665 602.1714719271624 156.4833080424886 602.1714719271624Z" transform="translate(2493 0)" fill="currentColor"/><path d="M219.44992412746586 100.24051593323216 223.82928679817906 327.4506828528073 444.7921092564492 542.345220030349H670.2094081942337L424.5538694992413 289.03414264036417L328.3110773899848 210.75720789074356ZM61.48179059180576 0V742H251.48482549317146V0ZM459.27465857359635 0 293.13808801213963 208.30880121396055 410.7261001517451 353.86267071320185 689.1403641881639 0Z" transform="translate(2798 0)" fill="currentColor"/></g><g filter="url(#grain-__UID__)"><g transform="scale(0.10043856133891234)"><g transform="translate(169.4142640364188 350.0)"><path d="M -99.07056145675264 -350.0 L -59.442336874051584 -348.8 L -19.814112291350526 -351.2 L 19.81411229135051 -348.8 L 59.44233687405159 -351.2 L 99.07056145675264 -348.8 L 99.07056145675264 350.0 L 59.44233687405159 351.2 L 19.81411229135051 348.8 L -19.814112291350526 351.2 L -59.442336874051584 348.8 L -99.07056145675264 351.2 Z" fill="url(#cy-__UID__)"/><path d="M -99.07056145675264 -56.0 L -59.442336874051584 -55.0 L -19.814112291350526 -57.0 L 19.81411229135051 -55.0 L 59.44233687405159 -57.0 L 99.07056145675264 -55.0 L 99.07056145675264 56.0 L 59.44233687405159 57.0 L 19.81411229135051 55.0 L -19.814112291350526 57.0 L -59.442336874051584 55.0 L -99.07056145675264 57.0 Z" fill="#fff" opacity=".18" transform="translate(0 -344.0)"/></g><g transform="translate(636.7579666160851 350.0)"><path d="M -99.07056145675264 -350.0 L -59.442336874051584 -348.8 L -19.814112291350526 -351.2 L 19.81411229135051 -348.8 L 59.44233687405159 -351.2 L 99.07056145675264 -348.8 L 99.07056145675264 350.0 L 59.44233687405159 351.2 L 19.81411229135051 348.8 L -19.814112291350526 351.2 L -59.442336874051584 348.8 L -99.07056145675264 351.2 Z" fill="url(#nv-__UID__)"/><path d="M -99.07056145675264 -56.0 L -59.442336874051584 -55.0 L -19.814112291350526 -57.0 L 19.81411229135051 -55.0 L 59.44233687405159 -57.0 L 99.07056145675264 -55.0 L 99.07056145675264 56.0 L 59.44233687405159 57.0 L 19.81411229135051 55.0 L -19.814112291350526 57.0 L -59.442336874051584 55.0 L -99.07056145675264 57.0 Z" fill="#fff" opacity=".18" transform="translate(0 -344.0)"/></g></g><g transform="translate(40.48538951905965 35.153496468619316) rotate(-51.36955099837561)" style="mix-blend-mode:screen" opacity="1.0"><path d="M -50.0 -14.0 L -30.0 -12.8 L -10.0 -15.2 L 10.0 -12.8 L 30.0 -15.2 L 50.0 -12.8 L 50.0 14.0 L 30.0 15.2 L 10.0 12.8 L -10.0 15.2 L -30.0 12.8 L -50.0 15.2 Z" fill="#d61f9c"/></g></g></g>`;
