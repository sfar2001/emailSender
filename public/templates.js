'use strict';
/**
 * Ready-made email templates + the default HTML signature for
 * Markgräfler Gebäudereinigung.
 *
 * Everything is written in the COMPANY voice ("wir") and signed by the company,
 * never a personal name. The signature is injected at load time (window.EMAIL_WRAP)
 * so the user's edited signature is always the one used.
 *
 * Template bodies are the MESSAGE ONLY (no wrapper, no signature). Subjects are
 * plain human text — no {{merge}} syntax on screen.
 */
(function () {
  const PINK = '#d76a97';
  const PINK_RULE = '#efb2cc';

  const SIGNATURE =
    `<table cellpadding="0" cellspacing="0" border="0" role="presentation" style="margin-top:20px;font-family:Arial,Helvetica,sans-serif">` +
    `<tr><td style="border-top:3px solid ${PINK_RULE};padding-top:12px">` +
    `<div style="font-family:Georgia,'Times New Roman',serif;font-size:19px;font-weight:bold;color:${PINK};letter-spacing:.2px">` +
    `<span style="color:${PINK}">&#9819;</span> Markgräfler Gebäudereinigung BW</div>` +
    `<div style="font-size:12px;color:#8a8a8a;margin-top:3px;letter-spacing:.3px">Professionelle Gebäudereinigung · Baden-Württemberg</div>` +
    `<div style="font-size:13px;color:#3a3a3a;line-height:1.7;margin-top:11px">` +
    `Tel.: <a href="tel:+490000000000" style="color:${PINK};text-decoration:none">[+49 … ]</a>` +
    ` &nbsp;·&nbsp; ` +
    `<a href="mailto:info@markgraefler-gebaeudereinigung.de" style="color:${PINK};text-decoration:none">info@markgraefler-gebaeudereinigung.de</a><br>` +
    `[Straße Nr., PLZ Ort]` +
    `</div></td></tr></table>`;

  // Wrap a message body in a tidy 600px container and append the signature.
  const wrapOpen =
    `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.65;color:#2b2b2b;max-width:600px">`;
  const wrapClose = `</div>`;
  window.EMAIL_WRAP = (inner, signature) => wrapOpen + inner + (signature || '') + wrapClose;

  const cta = (text) =>
    `<p style="margin:18px 0"><a href="mailto:info@markgraefler-gebaeudereinigung.de?subject=Angebot%20Geb%C3%A4udereinigung" ` +
    `style="display:inline-block;background:${PINK};color:#fff;text-decoration:none;font-weight:bold;` +
    `padding:11px 20px;border-radius:8px;font-size:14px">${text}</a></p>`;

  const TEMPLATES = [
    {
      id: 'intro',
      name: { de: 'Erstkontakt – Angebot', en: 'First contact – offer' },
      subject: { de: 'Ihr Angebot für professionelle Gebäudereinigung', en: 'Your offer for professional building cleaning' },
      body:
        `<p>Guten Tag,</p>` +
        `<p>wir sind die <b>Markgräfler Gebäudereinigung BW</b> und sorgen in ganz Baden-Württemberg für saubere, gepflegte Räumlichkeiten – zuverlässig, gründlich und zu fairen Konditionen.</p>` +
        `<p>Gerne unterstützen wir auch <b>{{client}}</b> mit:</p>` +
        `<ul style="margin:0 0 14px;padding-left:20px">` +
        `<li>Unterhaltsreinigung (Büro, Praxis, Ladenlokal)</li>` +
        `<li>Grund- und Bauendreinigung</li>` +
        `<li>Fenster- und Glasreinigung</li>` +
        `<li>Treppenhaus &amp; Gemeinschaftsflächen</li>` +
        `</ul>` +
        `<p>Gerne erstellen wir Ihnen ein <b>kostenloses, unverbindliches Angebot</b>, abgestimmt auf Ihren Bedarf.</p>` +
        cta('Kostenloses Angebot anfordern') +
        `<p>Über eine kurze Rückmeldung freuen wir uns.</p>` +
        `<p style="margin-bottom:0">Mit freundlichen Grüßen</p>`,
    },
    {
      id: 'office',
      name: { de: 'Büro- & Gewerbereinigung', en: 'Office & commercial cleaning' },
      subject: { de: 'Unterhaltsreinigung für Ihre Geschäftsräume', en: 'Cleaning service for your business premises' },
      body:
        `<p>Guten Tag,</p>` +
        `<p>ein gepflegtes Büro ist die Visitenkarte jedes Unternehmens. Die <b>Markgräfler Gebäudereinigung BW</b> übernimmt die regelmäßige Reinigung Ihrer Geschäftsräume – diskret, zu festen Zeiten und mit gleichbleibend hoher Qualität.</p>` +
        `<p>Für <b>{{client}}</b> bieten wir u. a.:</p>` +
        `<ul style="margin:0 0 14px;padding-left:20px">` +
        `<li>Tägliche oder wöchentliche Unterhaltsreinigung</li>` +
        `<li>Sanitär- und Küchenhygiene</li>` +
        `<li>Boden-, Teppich- und Fensterpflege</li>` +
        `<li>Feste Ansprechperson &amp; Qualitätskontrolle</li>` +
        `</ul>` +
        `<p>Gerne vereinbaren wir einen kurzen Vor-Ort-Termin und erstellen ein passgenaues Angebot.</p>` +
        cta('Vor-Ort-Termin vereinbaren') +
        `<p style="margin-bottom:0">Mit freundlichen Grüßen</p>`,
    },
    {
      id: 'followup',
      name: { de: 'Nachfass / Follow-up', en: 'Follow-up' },
      subject: { de: 'Kurze Nachfrage zu Ihrer Gebäudereinigung', en: 'A quick follow-up about your cleaning needs' },
      body:
        `<p>Guten Tag,</p>` +
        `<p>vor Kurzem haben wir Ihnen geschrieben, ob die <b>Markgräfler Gebäudereinigung BW</b> {{client}} bei der Reinigung unterstützen darf. Vielleicht ist unsere Nachricht im Alltag untergegangen – das verstehen wir gut.</p>` +
        `<p>Falls Interesse besteht, genügt eine kurze Antwort und wir melden uns mit einem unverbindlichen Angebot.</p>` +
        cta('Angebot anfordern') +
        `<p style="margin-bottom:0">Mit freundlichen Grüßen</p>`,
    },
  ];

  window.EMAIL_SIGNATURE = SIGNATURE;
  window.EMAIL_TEMPLATES = TEMPLATES;
})();
