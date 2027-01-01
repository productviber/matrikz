/**
 * The brands page. Plain browser JavaScript, sent inside page.html by
 * routes/admin/brands-screen.ts. Everything shown comes from /api/admin.
 *
 * Text from the server is only ever added as text (see h). The one place an
 * email's own HTML is shown is inside sandboxed frames that cannot run scripts.
 */
(() => {
  'use strict';

  const KEY = 'brands-admin-key';
  // The admin browser proxy (visibility-analytics/scripts) serves this page under
  // /marketing and adds the key to every request itself, so there is no sign-in.
  const BASE = location.pathname.replace(/\/admin\/brands\/?$/, '');
  const app = document.getElementById('app');
  const toastBox = document.getElementById('toast');
  let key = BASE ? 'proxy' : sessionStorage.getItem(KEY) ?? '';
  let route = location.hash;
  let turn = 0;
  let unsaved = false;
  /** A key just created, kept on screen until the page is left: { slug, key }. */
  let newKey = null;

  // ─── Words ────────────────────────────────────────────────────────────────

  const EVENTS = {
    'user.signup': 'When someone signs up',
    'lead.captured': 'When someone leaves their details',
    'trial.started': 'When someone starts a trial',
    'user.converted': 'When someone becomes a customer',
    'user.churned': 'When someone cancels',
    'outbound.prospect_discovered': 'When a new prospect is found (cold email)',
    'affiliate.conversion': 'When an affiliate earns a commission',
    'share.engaged': 'When someone reads a shared report',
    'share.cta_clicked': 'When someone clicks through from a shared report',
    'share.converted': 'When a shared report brings in a customer',
    'shop.listing_published': 'When a shop’s page goes online (an invitation)',
  };
  const NEW_SERIES_EVENTS = Object.keys(EVENTS).slice(0, 6);
  const STATUS = {
    draft: ['Not started', ''],
    active: ['On', 'good'],
    paused: ['Paused', 'warn'],
  };
  /** The furthest an email got, as [text, tone]. */
  function progress(send) {
    if (send.replied_at) return ['Replied', 'good'];
    if (send.clicked_at) return ['Clicked', 'good'];
    if (send.opened_at) return ['Opened', 'good'];
    if (send.bounced_at && !send.delivered_at) return ['Did not arrive', 'warn'];
    if (send.delivered_at) return ['Arrived', 'good'];
    return { sent: ['Sent', 'good'], scheduled: ['Waiting', ''], paused: ['On hold', ''], cancelled: ['Cancelled', ''], failed: ['Failed', 'warn'] }[send.status]
      ?? [send.status, ''];
  }
  const PEOPLE = { prospect: 'Prospects', engaged: 'Engaged', lead: 'Leads', trial: 'On trial', customer: 'Customers', churned: 'Cancelled' };
  /** Why an address is on the do-not-email list: as a sentence, and after a number. */
  const LISTED = {
    unsubscribed: ['Asked not to be emailed', 'asked not to be emailed'],
    spam_complaint: ['Reported an email as spam', 'reported an email as spam'],
    hard_bounce: ['Refused our mail', 'refused our mail'],
    manual: ['Added by us', 'added by us'],
  };
  /** Pages that are not a brand. No brand can take one of these names. */
  const PAGES = ['new', 'do-not-email'];
  const FIELDS = {
    name: ['Brand name', ''],
    senderName: ['Sender name', 'Who the email is from, such as “Robin at Beeline”.'],
    senderEmail: ['Sender address', 'Its domain must be verified in Brevo, or emails will be refused.'],
    replyTo: ['Replies go to', 'Leave blank to use the sender address.'],
    homeUrl: ['Home page', 'Where links in the emails go.'],
    appUrl: ['App or dashboard', 'Leave blank to use the home page.'],
    pricingUrl: ['Pricing page', 'Leave blank to use the home page.'],
    unsubscribeBase: ['Unsubscribe page', 'The address serving the way out, best on the domain the emails come from. Blank uses visibility.clodo.dev, which in a brand’s email names a domain the reader has never dealt with. It must be a host this worker answers on — see its routes.'],
    dailySendLimit: ['Emails a day', 'The most this brand sends in a day, counting every sequence. Blank means no limit, which suits mail one person is waiting for and not a send to thousands at once. Anything over it waits for the next day, oldest first. Invitations to listed shops are spread over the day, and stop at 50 a day when this is blank.'],
    signOff: ['Sign-off', 'The last line of each email.'],
  };
  const LABELS = {
    firstName: 'First name', companyName: 'Company', email: 'Email address', brandName: 'Brand name',
    signOff: 'Sign-off', unsubscribe: 'Unsubscribe link',
  };
  const PLACEHOLDER = /\{\{\s*([\w.]+)\s*(?:\|([^{}]*))?\}\}/g;

  /** "onboarding-day1" or "auditScore" to "Onboarding day 1", "Audit score". */
  function words(name) {
    const text = name.replace(/([a-z])([A-Z0-9])/g, '$1 $2').replace(/[-_.]+/g, ' ').toLowerCase();
    return text.charAt(0).toUpperCase() + text.slice(1);
  }
  const eventText = (event) => EVENTS[event] ?? `When “${event}” happens`;
  function delayText(days) {
    if (days === 0) return 'Right away';
    if (days < 1) return `After ${Math.round(days * 24)} hours`;
    return days === 1 ? 'After 1 day' : `After ${Math.round(days * 10) / 10} days`;
  }
  const dateText = (seconds) => new Date(seconds * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const slugify = (text) => text.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '');

  // ─── Building blocks ──────────────────────────────────────────────────────

  /** Make an element. Strings become text, never HTML. */
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [name, value] of Object.entries(props ?? {})) {
      if (value === undefined || value === null || value === false || name === 'value') continue;
      if (name.startsWith('on')) el.addEventListener(name.slice(2), value);
      else el.setAttribute(name, value === true ? '' : value);
    }
    el.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
    if (props?.value !== undefined && props.value !== null) el.value = props.value;
    return el;
  }

  let toastTimer = 0;
  function toast(message, isError = false) {
    toastBox.textContent = message;
    toastBox.className = isError ? 'show error' : 'show';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastBox.className = ''; }, isError ? 9000 : 4000);
  }

  const api = (method, path, body) => request(method, `/api/admin/brands${path}`, body);

  async function request(method, path, body) {
    let response;
    try {
      response = await fetch(BASE + path, {
        method,
        headers: { ...(BASE ? {} : { Authorization: `Bearer ${key}` }), 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new Error('Could not reach the server. Nothing was changed.');
    }
    const result = await response.json().catch(() => ({}));
    if (response.ok) return result.data;
    const error = new Error(response.status === 401
      ? 'Your admin key is no longer accepted. Sign out and in again.'
      : String(result.error ?? 'Something went wrong. Please try again.')
        // The server names fields the way the API does.
        .replace(/^(\w+)(?= must| is required)/, (field) => FIELDS[field]?.[0] ?? words(field)));
    error.status = response.status;
    throw error;
  }

  /** A button that waits for its work, and says so if it fails. */
  function button(text, onclick, className = '') {
    const el = h('button', { type: 'button', class: className }, text);
    el.addEventListener('click', async () => {
      el.disabled = true;
      try {
        await onclick();
      } catch (error) {
        toast(error.message, true);
      } finally {
        el.disabled = false;
      }
    });
    return el;
  }

  /** Ask something in a dialog. Resolves to the field values, or null if cancelled. */
  function ask({ title, text, confirm, danger, fields = [] }) {
    return new Promise((resolve) => {
      let answer = null;
      const inputs = Object.fromEntries(fields.map((field) => [field.name, field.input]));
      const box = h('dialog', { class: 'stack' },
        h('h2', {}, title),
        text && h('p', {}, text),
        h('form', {
          class: 'stack',
          onsubmit(event) {
            event.preventDefault();
            answer = Object.fromEntries(Object.entries(inputs).map(([name, input]) => [name, input.value.trim()]));
            box.close();
          },
        },
        fields.map((field) => h('label', {}, field.label, field.input)),
        h('div', { class: 'row' },
          h('button', { class: danger ? 'danger' : 'primary' }, confirm),
          h('button', { type: 'button', onclick: () => box.close() }, 'Cancel'))));
      box.addEventListener('close', () => { box.remove(); resolve(answer); });
      document.body.append(box);
      box.showModal();
    });
  }

  /** People type "example.com", so add the https:// for them. */
  function urlInput(props) {
    const input = h('input', { type: 'url', placeholder: 'https://', ...props });
    input.addEventListener('change', () => {
      const typed = input.value.trim();
      if (typed && !/^[a-z]+:/i.test(typed) && !typed.startsWith('{{')) input.value = `https://${typed}`;
    });
    return input;
  }

  const tag = (text, tone = '') => h('span', { class: `tag ${tone}` }, text);
  const link = (slug, ...rest) => `#/${[slug, ...rest].join('/')}`;

  // ─── Signing in ───────────────────────────────────────────────────────────

  function showSignIn() {
    if (BASE) {
      app.replaceChildren(h('div', { class: 'panel signin stack' },
        h('h1', {}, 'Brands and emails'),
        h('p', {}, 'The admin proxy’s key was not accepted. Start it again with the marketing worker’s key in MARKETING_ADMIN_TOKEN.')));
      return;
    }
    const input = h('input', { type: 'password', required: true, autocomplete: 'current-password' });
    const problem = h('p', { role: 'alert' });
    app.replaceChildren(h('form', {
      class: 'panel signin stack',
      async onsubmit(event) {
        event.preventDefault();
        key = input.value.trim();
        problem.textContent = 'Checking…';
        try {
          await api('GET', '');
          sessionStorage.setItem(KEY, key);
          render();
        } catch (error) {
          key = '';
          problem.textContent = error.status === 401 ? 'That key was not accepted.' : error.message;
        }
      },
    },
    h('h1', {}, 'Brands and emails'),
    h('label', {}, 'Admin key', input),
    h('p', { class: 'muted small' }, 'This is the marketing worker’s ADMIN_TOKEN. It is kept until you close this tab or sign out.'),
    h('button', { class: 'primary' }, 'Sign in'),
    problem));
    input.focus();
  }

  async function signOut() {
    if (unsaved && !(await confirmLeave())) return;
    unsaved = false;
    turn++;
    newKey = null;
    key = '';
    sessionStorage.removeItem(KEY);
    showSignIn();
  }

  // ─── Moving around ────────────────────────────────────────────────────────

  const confirmLeave = () => ask({
    title: 'Leave without saving?', text: 'Your changes to this page will be lost.', confirm: 'Leave', danger: true,
  });

  window.addEventListener('hashchange', async () => {
    if (location.hash === route) return;
    const target = location.hash;
    if (unsaved) {
      history.replaceState(null, '', route || '#');
      if (!(await confirmLeave())) return;
      unsaved = false;
      history.replaceState(null, '', target);
    }
    route = target;
    newKey = null;
    render();
  });
  window.addEventListener('beforeunload', (event) => { if (unsaved) event.preventDefault(); });

  function go(hash) {
    unsaved = false;
    if (location.hash === hash) render();
    else location.hash = hash;
  }

  async function render() {
    if (!key) return showSignIn();
    const mine = ++turn;
    const [slug, section, item] = location.hash.slice(2).split('/').map(decodeURIComponent);
    try {
      const { brands, origin } = await api('GET', '');
      const brand = brands.find((candidate) => candidate.slug === slug);
      if (!slug || (!brand && !PAGES.includes(slug))) {
        route = link(brands[0].slug);
        history.replaceState(null, '', route);
        return render();
      }
      const content = slug === 'new' ? newBrandPage()
        : slug === 'do-not-email' ? await doNotEmailPage(section)
        : section === 'emails' && item ? await emailPage(brand, item)
          : section === 'new-series' ? newSeriesPage(brand)
            : await brandPage(brand, section, origin);
      // Someone may have moved on while this was loading.
      if (mine !== turn) return;
      app.replaceChildren(h('div', { class: 'shell' }, sidebar(brands, slug), h('main', { class: 'stack' }, content)));
      window.scrollTo(0, 0);
    } catch (error) {
      if (mine !== turn) return;
      if (error.status === 401) {
        key = '';
        sessionStorage.removeItem(KEY);
        showSignIn();
      }
      toast(error.message, true);
    }
  }

  function sidebar(brands, current) {
    return h('nav', { class: 'side', 'aria-label': 'Brands' },
      h('strong', {}, 'Brands'),
      brands.map((brand) => h('a', { href: link(brand.slug), 'aria-current': brand.slug === current && 'page' },
        brand.name, tag(...STATUS[brand.status]))),
      h('a', { href: link('new'), 'aria-current': current === 'new' && 'page' }, 'Add a brand'),
      h('a', { href: link('do-not-email'), 'aria-current': current === 'do-not-email' && 'page' }, 'Do-not-email list'),
      !BASE && h('button', { type: 'button', class: 'plain end', onclick: signOut }, 'Sign out'));
  }

  // ─── One brand ────────────────────────────────────────────────────────────

  async function brandPage(brand, asked, origin) {
    const isVisibility = brand.slug === 'visibility';
    const tabs = [['results', 'Results'], ['emails', 'Emails'], ['activity', 'Activity'], ['settings', 'Sender and links'], ...(isVisibility ? [] : [['connection', 'Connection']])];
    // A brand that has never been on has no results, so start with its emails.
    const section = tabs.some(([id]) => id === asked) ? asked : brand.status === 'draft' ? 'emails' : 'results';
    const { sequences } = await api('GET', `/${brand.slug}/sequences`);
    const left = isVisibility ? [] : stepsLeft(brand, sequences, section);
    const people = Object.entries(brand.contacts).filter(([, count]) => count > 0);
    const body = section === 'settings' ? settingsForm(brand)
      : section === 'connection' ? connectionPanel(brand, origin)
        : section === 'activity' ? await activityTab(brand)
          : section === 'results' ? await resultsTab(brand)
            : await emailsTab(brand, sequences);

    return [
      h('div', { class: 'row spread' },
        h('div', { class: 'tight' },
          h('div', { class: 'row' }, h('h1', {}, brand.name), tag(...STATUS[brand.status])),
          h('p', { class: 'muted' }, brand.sender ? `From ${brand.sender.name} <${brand.sender.email}>` : 'No sender yet'),
          h('p', { class: 'muted small' }, people.length
            ? people.map(([status, count]) => `${PEOPLE[status] ?? words(status)}: ${count.toLocaleString()}`).join(', ')
            : 'No people yet')),
        powerButton(brand, sequences, left.length === 0)),
      left.length > 0
        ? h('div', { class: 'notice' },
          brand.status === 'active' ? `${brand.name} is on, but this is still to do:` : `Before you turn ${brand.name} on:`,
          h('ol', {}, left.map(([text, href]) => h('li', {}, href ? h('a', { href }, text) : text))))
        : brand.status === 'draft' && h('div', { class: 'notice good' }, `${brand.name} is ready. Turn it on to start sending.`),
      h('div', { class: 'tabs' }, tabs.map(([id, label]) =>
        h('a', { href: link(brand.slug, id), 'aria-current': section === id && 'page' }, label))),
      body,
    ];
  }

  /** What a new brand still needs, in the order to do it: [text, link]. */
  function stepsLeft(brand, sequences, section) {
    const blank = ['senderName', 'senderEmail', 'homeUrl'].filter((name) => !brand.settings[name]);
    const unwritten = sequences.flatMap((sequence) => sequence.steps).filter((step) => !step.hasEmail);
    const count = unwritten.length === 1 ? '1 email' : `${unwritten.length} emails`;
    return [
      blank.length > 0 && [`Fill in the ${blank.map((name) => FIELDS[name][0].toLowerCase()).join(', ')}`, link(brand.slug, 'settings')],
      sequences.length === 0 && ['Add a series of emails', link(brand.slug, 'new-series')],
      unwritten.length > 0 && [`Write ${count}`, link(brand.slug, 'emails', unwritten[0].emailKey)],
      sequences.length > 0 && !sequences.some((sequence) => sequence.active) && ['Turn on a series', section !== 'emails' && link(brand.slug, 'emails')],
      !brand.hasEventKey && ['Connect its website or app, so we hear about signups', link(brand.slug, 'connection')],
    ].filter(Boolean);
  }

  function powerButton(brand, sequences, ready) {
    if (brand.status === 'active') {
      return button('Pause', async () => {
        const sure = await ask({
          title: `Pause every ${brand.name} email?`,
          text: 'Nobody gets one until you turn it back on. Emails already waiting then carry on where they left off.',
          confirm: 'Pause', danger: true,
        });
        if (sure) await setStatus(brand, 'paused', `${brand.name} is paused.`);
      });
    }
    const el = button(brand.status === 'paused' ? 'Turn back on' : 'Turn on', async () => {
      const sure = await ask({
        title: `Turn on ${brand.name}?`,
        text: sequences.some((sequence) => sequence.active)
          ? 'People will start getting the emails in every series that is on.'
          : 'No series is on yet, so nothing is sent until you turn one on.',
        confirm: 'Turn on',
      });
      if (sure) await setStatus(brand, 'active', `${brand.name} is on.`);
    }, ready ? 'primary' : '');
    el.disabled = brand.missing.length > 0;
    return el;
  }

  async function setStatus(brand, status, message) {
    await api('PUT', `/${brand.slug}`, { status });
    toast(message);
    await render();
  }

  // ─── Results ──────────────────────────────────────────────────────────────

  const PERIODS = [['0', 'All time'], ['365', 'Last 12 months'], ['90', 'Last 90 days'], ['30', 'Last 30 days']];
  let period = '0';

  const count = (number, one, many = `${one}s`) => `${number.toLocaleString()} ${number === 1 ? one : many}`;

  /** A percentage, or the plain numbers when there are too few for one to mean anything. */
  function share(part, whole) {
    if (whole === 0) return '–';
    if (whole < 20) return `${part} of ${whole}`;
    const percent = (part / whole) * 100;
    return part > 0 && percent < 1 ? '<1%' : `${Math.round(percent)}%`;
  }

  async function resultsTab(brand) {
    const results = await api('GET', `/${brand.slug}/results${period === '0' ? '' : `?days=${period}`}`);
    const { totals, people, joined, colleaguesJoined } = results;
    const known = totals.arrived + totals.refused;
    const picker = h('select', {
      'aria-label': 'Period', value: period,
      onchange() { period = picker.value; render(); },
    }, PERIODS.map(([value, label]) => h('option', { value }, label)));
    picker.value = period;
    const trouble = results.trouble && h('div', { class: 'notice' }, troubleText(results.trouble));

    if (totals.sent === 0) {
      return h('div', { class: 'stack' }, trouble,
        h('section', { class: 'panel tight' },
          h('div', { class: 'row spread' }, h('h2', {}, period === '0' ? 'Nothing sent yet' : 'Nothing sent in this period'), h('div', { class: 'picker' }, picker)),
          h('p', { class: 'muted' }, 'Once emails go out, this shows how many arrive, get opened and lead to a signup.')));
    }

    // Each step is compared with the one it depends on, not with everything sent.
    // With no reports at all a zero would be a guess, so those steps say so instead.
    const steps = [
      ['Sent', totals.sent, ''],
      ['Arrived', totals.arrived, `${share(totals.arrived, known)} of those Brevo reported on`],
      ['Opened', totals.opened, `${share(totals.opened, totals.arrived)} of those that arrived`],
      ['Clicked', totals.clicked, `${share(totals.clicked, totals.arrived)} of those that arrived`],
      results.repliesCounted && ['Replied', totals.replied, `${share(totals.replied, totals.arrived)} of those that arrived`],
    ].filter(Boolean);
    const inbox = brand.settings.replyTo ?? brand.sender?.email;

    return h('div', { class: 'stack' }, trouble,
      h('section', { class: 'panel stack' },
        h('div', { class: 'row spread' },
          h('p', { class: 'headline' },
            `${count(people, 'person was', 'people were')} emailed. `,
            joined === 0 ? 'None of them has signed up or bought since' : `${joined.toLocaleString()} of them signed up or bought since`,
            colleaguesJoined > 0 ? `${joined === 0 ? ', but' : ', and so did'} ${count(colleaguesJoined, 'other person', 'other people')} at companies you emailed${joined === 0 ? ' did.' : '.'}` : '.'),
          h('div', { class: 'picker' }, picker)),
        h('dl', { class: 'funnel' }, steps.map(([label, number, note]) => h('div', {},
          h('dt', {}, label),
          h('dd', { class: 'bar-track', 'aria-hidden': 'true' }, number > 0 && h('span', { style: `width:${(number / totals.sent) * 100}%` })),
          h('dd', {}, label !== 'Sent' && known === 0
            ? h('span', { class: 'muted' }, 'Not known yet')
            : [h('strong', {}, number.toLocaleString()), note && h('span', { class: 'muted small' }, ` ${note}`)])))),
        h('ul', { class: 'muted small notes' },
          h('li', {}, 'Signups are matched by email address or company, so someone who signs up with a personal address is missed.'),
          h('li', {}, 'Clicks on Unsubscribe are not counted as clicks.'),
          h('li', {}, 'Opens are a rough guide. Some mail apps hide them, and some security tools open every email.'),
          results.optedOut > 0 && h('li', {}, `${count(results.optedOut, 'person', 'people')} asked not to be emailed again.`),
          !results.repliesCounted && inbox && h('li', {}, `Replies go to ${inbox} and are not counted here.`),
          results.unreported > 0 && results.historyLoaded && h('li', {}, `Brevo has no record of ${count(results.unreported, 'email')}, so percentages leave ${results.unreported === 1 ? 'it' : 'them'} out.`))),
      results.reacted?.length > 0 && reactedPanel(results.reacted),
      results.invitesHeld && h('div', { class: 'notice' }, heldText(results.invitesHeld)),
      results.invitesWaiting && waitingPanel(results.invitesWaiting, results.invitesHeld),
      results.unreported > 0 && !results.historyLoaded && historyNotice(results.unreported),
      // The invitations' own notice has said it already.
      !results.invitesHeld && known >= 50 && totals.refused / known > 0.05 && h('div', { class: 'notice' },
        `${share(totals.refused, known)} of emails did not arrive. Above 5%, mail services start to treat a sender as spam, so check the addresses before sending more.`),
      results.series.map((series) => seriesResults(brand, series)),
      // First load what Brevo knows, or there is little to copy.
      results.copiedAt !== undefined && (results.historyLoaded || results.unreported === 0) && copilotCopy(results.copiedAt));
  }

  /** Brevo takes none of this brand's mail. No email is lost, but someone may have to act. */
  function troubleText({ at, status, message }) {
    const what = {
      400: 'Brevo does not accept this brand’s sender address',
      401: 'Brevo does not accept this brand’s key, or the key is missing',
      402: 'The Brevo account has no credits left, or is not activated yet',
      403: 'Brevo does not let this account send',
      429: 'Brevo asked us to slow down',
    }[status] ?? 'Brevo is not working at the moment';
    const said = /"message":\s*"([^"]+)"/.exec(message)?.[1];
    return `${what}. This brand’s emails are waiting, and none is lost. We last tried ${dateText(at)}, and try again every half hour.${said ? ` Brevo’s own words: “${said}”.` : ''}`;
  }

  function heldText({ reason, sent, count: n, confirmedMayGo }) {
    if (reason === 'no_reports') return `Invitations are on hold. ${count(n, 'was', 'were')} sent more than a day ago and Brevo has not said whether any arrived. Check that Brevo’s webhook is set up for this brand.`;
    const why = reason === 'bounces' ? 'did not arrive' : n === 1 ? 'was reported as spam' : 'were reported as spam';
    const what = `${n} of the ${sent} invitations sent in the last 7 days ${why}`;
    return confirmedMayGo
      ? `${what}. Until those days have passed, only addresses known to exist get an invitation. The others stay queued.`
      : `Invitations are on hold: ${what}. They stay queued and start again as those days pass.`;
  }

  function waitingPanel({ count: waiting, confirmed, perDay, hours }, held) {
    const days = Math.ceil(waiting / perDay);
    const unchecked = waiting - confirmed;
    return h('section', { class: 'panel tight' },
      h('h2', {}, `${count(waiting, 'invitation')} still to go`),
      h('p', {}, `Up to ${perDay} leave each day, spread between ${hours.from}:00 and ${hours.to}:00 ${hours.place} time.`,
        !held && ` At that pace the last one goes in about ${count(days, 'day')}.`),
      h('p', { class: 'muted' }, unchecked === 0 ? 'Every one of these addresses is known to exist.'
        : confirmed === 0 ? 'None of these addresses is known to exist yet. Once they have been checked, those that do go first.'
          : `${count(confirmed, 'address is', 'addresses are')} known to exist and go first. The other ${unchecked.toLocaleString()} have not been confirmed.`));
  }

  /** The people behind the numbers. Someone who clicked is worth more than a percentage. */
  function reactedPanel(people) {
    return h('section', { class: 'panel' },
      h('h2', {}, 'Who opened, clicked or replied'),
      h('p', { class: 'muted' }, 'Start with those who replied or clicked: a personal message to them is the most likely to get an answer.'),
      h('ul', { class: 'emails sends' }, people.map((person) => {
        const did = person.repliedAt ? ['Replied', person.repliedAt] : person.clickedAt ? ['Clicked', person.clickedAt] : ['Opened', person.openedAt];
        return h('li', {},
          h('span', { class: 'when muted small' }, dateText(did[1])),
          h('span', { class: 'tight' },
            h('div', { class: 'subject' },
              person.page ? h('a', { href: person.page, target: '_blank', rel: 'noopener noreferrer' }, person.name ?? person.page) : person.name ?? person.email,
              person.place && `, ${person.place}`),
            h('div', { class: 'subject small' }, h('a', { href: `mailto:${person.email}` }, person.email))),
          h('span', { class: 'row' }, ['lead', 'trial', 'customer'].includes(person.status) && tag('Signed up', 'good'), tag(did[0], did[0] === 'Opened' ? '' : 'good')));
      })));
  }

  function historyNotice(unreported) {
    const status = h('p', { role: 'status', hidden: true });
    const load = button('Load past results', async () => {
      const mine = turn;
      let cursor = null;
      let found = 0;
      status.hidden = false;
      status.textContent = 'Asking Brevo…';
      do {
        let page;
        try {
          page = await request('POST', '/api/admin/emails/history', { cursor });
        } catch (error) {
          status.textContent = `Stopped. ${count(found, 'result')} loaded so far. Trying again is safe.`;
          throw error;
        }
        cursor = page.cursor;
        found += page.found;
        status.textContent = `Reading back to ${new Date(page.readBackTo).toLocaleDateString(undefined, { dateStyle: 'medium', timeZone: 'UTC' })}. ${count(found, 'result')} so far. Keep this page open.`;
      } while (cursor && mine === turn);
      if (mine !== turn) return;
      toast(`${count(found, 'result')} loaded.`);
      await render();
    });
    return h('div', { class: 'notice stack' },
      h('p', {}, `We don’t know yet what happened to ${count(unreported, 'of these emails', 'of these emails')}. Brevo may still have a record. Loading it sends nothing and changes no contacts.`),
      load, status);
  }

  /** The Copilot hears of new results by itself, but not of those from before that worked. */
  function copilotCopy(copiedAt) {
    const status = h('p', { role: 'status', hidden: true });
    const copy = button(copiedAt ? 'Copy again' : 'Copy past results to the Copilot', async () => {
      const mine = turn;
      let cursor = null;
      let people = 0;
      let matched = 0;
      status.hidden = false;
      status.textContent = 'Copying…';
      do {
        let page;
        try {
          page = await request('POST', '/api/admin/emails/history/copy', { cursor });
        } catch (error) {
          status.textContent = `Stopped. Results of ${count(matched, 'person', 'people')} copied so far. Trying again is safe.`;
          throw error;
        }
        cursor = page.cursor;
        people += page.people;
        matched += page.matched;
        status.textContent = `${count(people, 'person', 'people')} checked. Keep this page open.`;
      } while (cursor && mine === turn);
      if (mine !== turn) return;
      toast(`Copied the results of ${count(matched, 'person', 'people')}. The Copilot doesn’t have the other ${(people - matched).toLocaleString()}.`);
      await render();
    });
    return h('section', { class: 'panel tight stack' },
      h('p', { class: 'muted' }, copiedAt
        ? `Past results were copied to the Copilot on ${new Date(copiedAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}. New ones reach it by themselves.`
        : 'The Copilot doesn’t know what became of earlier cold emails. Copying the results sends no email and changes no contacts.'),
      h('div', {}, copy), status);
  }

  function seriesResults(brand, series) {
    // Point out an email that clearly lags the rest, once there is enough to go on.
    const judged = series.emails.filter((email) => email.arrived >= 50);
    const rate = (email) => email.opened / email.arrived;
    const usual = judged.reduce((total, email) => total + email.opened, 0) / judged.reduce((total, email) => total + email.arrived, 0);
    const last = judged.length > 1 ? judged.reduce((lowest, email) => (rate(email) < rate(lowest) ? email : lowest)) : null;
    const weakest = last && rate(last) < usual * 0.75 ? last : null;

    return h('section', { class: 'panel' },
      h('h2', {}, series.name),
      h('p', { class: 'muted' }, `${eventText(series.event)}. ${count(series.people, 'person', 'people')} emailed.`),
      h('div', { class: 'scroll' }, h('table', {},
        h('thead', {}, h('tr', {}, ['Email', 'Sent', 'Arrived', 'Opened', 'Clicked'].map((label) => h('th', { scope: 'col' }, label)))),
        h('tbody', {}, series.emails.map((email) => h('tr', {},
          h('th', { scope: 'row' }, h('a', { href: link(brand.slug, 'emails', email.key) }, words(email.key)), ' ', email === weakest && tag('Opened least', 'warn')),
          h('td', {}, email.sent.toLocaleString()),
          h('td', {}, share(email.arrived, email.arrived + email.refused)),
          h('td', {}, share(email.opened, email.arrived)),
          h('td', {}, share(email.clicked, email.arrived))))))));
  }

  // ─── Activity ─────────────────────────────────────────────────────────────

  /** Why an email did not go out, in words. What the server wrote is for its log. */
  function reasonText(error) {
    const [, reason, tries] = /^(.*?)(?: \(try (\d+)\))?$/s.exec(error);
    return tries ? `${plainReason(reason)}. We try again soon.` : plainReason(reason);
  }

  function plainReason(error) {
    const unfilled = [...error.matchAll(PLACEHOLDER)].map((match) => (LABELS[match[1]] ?? words(match[1])).toLowerCase());
    if (unfilled.length > 0) return `We don’t have what this email needs: ${unfilled.join(', ')}`;
    if (/^Brevo did not answer|^Brevo API error 5/.test(error)) return 'Brevo was not working';
    const provider = /^Brevo API error (\d+)/.exec(error);
    if (provider) return /email is not valid/.test(error) ? 'Brevo says this address is not valid' : `Brevo did not take it (error ${provider[1]})`;
    if (/^mx_verification_failed/.test(error)) return 'Its domain takes no mail';
    if (/^manual_cancel/.test(error)) return 'Cancelled by hand';
    if (/D1_ERROR|^KV |subrequest|network|timed? ?out/i.test(error)) return 'Something failed on our side';
    const known = { suppressed: 'On the do-not-email list', bounced_before: 'Its mail server has refused us before' }[error];
    // A sentence gets its capital, a domain at the start of one does not.
    return known ?? (/^\S+\.\S/.test(error) ? error : error.charAt(0).toUpperCase() + error.slice(1));
  }

  /** The subject as sent. One with gaps was never sent, so its name says more. */
  function subjectOrName(send) {
    const usable = send.subject && send.subject !== send.template_key && !send.subject.includes('{{');
    return usable ? send.subject : words(send.template_key);
  }

  async function activityTab(brand) {
    const { sends } = await request('GET', `/api/admin/emails/sends?limit=50&brand=${encodeURIComponent(brand.slug)}`);
    if (sends.length === 0) {
      return h('section', { class: 'panel tight' },
        h('h2', {}, 'Nothing sent yet'),
        h('p', { class: 'muted' }, 'Emails appear here as soon as someone joins a series, starting with the ones waiting to go out.'));
    }
    return h('section', { class: 'panel' },
      h('h2', {}, 'Latest emails'),
      h('ul', { class: 'emails sends' }, sends.map((send) => {
        const [text, tone] = progress(send);
        return h('li', {},
          h('span', { class: 'when muted small' }, send.status === 'paused' ? 'No date set' : dateText(send.sent_at ?? send.scheduled_at)),
          h('span', { class: 'tight' },
            h('div', { class: 'subject' }, send.contact_email),
            h('div', { class: 'subject muted small' }, subjectOrName(send)),
            send.error && !send.sent_at && h('div', { class: 'subject small' }, reasonText(send.error))),
          tag(text, tone));
      })));
  }

  async function emailsTab(brand, sequences) {
    const isVisibility = brand.slug === 'visibility';
    const { emails } = await api('GET', `/${brand.slug}/emails`);
    const byKey = new Map(emails.map((email) => [email.key, email]));
    const unused = emails.filter((email) => email.usedIn.length === 0);

    const item = (email, when) => h('li', {}, h('a', { href: link(brand.slug, 'emails', email.key) },
      h('span', { class: 'when muted small' }, when),
      h('span', { class: 'subject' }, email.source === 'missing' ? words(email.key) : email.subject),
      email.source === 'missing' ? tag('Not written', 'warn') : email.source === 'edited' && isVisibility ? tag('Edited') : h('span', {})));

    return h('div', { class: 'stack' },
      sequences.map((sequence) => h('section', { class: 'panel' },
        h('div', { class: 'row spread' },
          h('div', { class: 'tight' },
            h('div', { class: 'row' }, h('h2', {}, sequence.name), sequence.active ? tag('On', 'good') : tag('Off')),
            h('p', { class: 'muted' }, eventText(sequence.event))),
          !isVisibility && seriesButtons(brand, sequence)),
        h('ul', { class: 'emails' }, sequence.steps.map((step) => item(byKey.get(step.emailKey), delayText(step.delayDays)))))),
      sequences.length === 0 && h('section', { class: 'panel tight' },
        h('h2', {}, 'No emails yet'),
        h('p', { class: 'muted' }, 'A series is one or more emails sent after something happens, such as a signup.')),
      unused.length > 0 && h('section', { class: 'panel' },
        h('h2', {}, 'Not in any series'),
        h('ul', { class: 'emails' }, unused.map((email) => item(email, 'Never sent')))),
      isVisibility
        ? h('p', { class: 'muted small' }, 'Visibility’s series and their timing are part of the code. You can change what each email says.')
        : h('p', {}, h('a', { href: link(brand.slug, 'new-series') }, 'Add a series')));
  }

  function seriesButtons(brand, sequence) {
    const path = `/${brand.slug}/sequences/${sequence.id}`;
    return h('div', { class: 'row' },
      !sequence.active && button('Delete', async () => {
        const sure = await ask({ title: `Delete “${sequence.name}”?`, text: 'What you wrote for its emails is kept.', confirm: 'Delete', danger: true });
        if (!sure) return;
        await api('DELETE', path);
        toast('Series deleted.');
        await render();
      }, 'plain'),
      button(sequence.active ? 'Turn off' : 'Turn on', async () => {
        if (!sequence.active && sequence.steps.some((step) => !step.hasEmail)) throw new Error('Write every email in this series first.');
        const sure = await ask(sequence.active
          ? { title: `Turn off “${sequence.name}”?`, text: 'Nobody new will join it. People already in it still get their remaining emails. To stop those too, pause the brand.', confirm: 'Turn off' }
          : { title: `Turn on “${sequence.name}”?`, text: `${eventText(sequence.event)}, they will get these emails${brand.status === 'active' ? '' : ` once ${brand.name} is on`}.`, confirm: 'Turn on' });
        if (!sure) return;
        await api('PUT', path, { active: !sequence.active });
        toast(sequence.active ? 'Series is off.' : 'Series is on.');
        await render();
      }));
  }

  // ─── Sender and links ─────────────────────────────────────────────────────

  function fieldInputs(names, values, hints = {}) {
    const inputs = {};
    const labels = names.map((name) => {
      const [label, hint] = FIELDS[name];
      const props = { value: values[name] ?? '', maxlength: 200, required: name === 'name', placeholder: hints[name] };
      inputs[name] = /Url/.test(name) ? urlInput(props)
        : h('input', { ...props, type: /Email|replyTo/.test(name) ? 'email' : 'text' });
      return h('label', {}, label, inputs[name], hint && h('span', { class: 'muted small' }, hint));
    });
    return { inputs, labels };
  }

  function settingsForm(brand) {
    const isVisibility = brand.slug === 'visibility';
    const names = isVisibility ? ['name', 'senderName', 'senderEmail', 'replyTo'] : Object.keys(FIELDS);
    const { inputs, labels } = fieldInputs(names, brand.settings, {
      senderName: isVisibility ? brand.sender?.name : undefined,
      senderEmail: isVisibility ? brand.sender?.email : undefined,
      signOff: brand.signOff,
    });
    const save = h('button', { class: 'primary' }, 'Save');
    return h('form', {
      class: 'panel stack',
      oninput() { unsaved = true; },
      async onsubmit(event) {
        event.preventDefault();
        const changed = Object.fromEntries(names
          .map((name) => [name, inputs[name].value.trim() || null])
          .filter(([name, value]) => value !== (brand.settings[name] ?? null)));
        if (Object.keys(changed).length === 0) return toast('Nothing to save.');
        save.disabled = true;
        try {
          await api('PUT', `/${brand.slug}`, changed);
          unsaved = false;
          toast('Saved.');
          await render();
        } catch (error) {
          toast(error.message, true);
        } finally {
          save.disabled = false;
        }
      },
    },
    h('div', { class: 'fields' }, labels),
    isVisibility && h('p', { class: 'muted small' }, 'Leave the sender blank to keep the one shown in grey. Visibility’s links and sign-off are written into each email, so change them there.'),
    h('div', {}, save));
  }

  function newBrandPage() {
    const { inputs, labels } = fieldInputs(Object.keys(FIELDS), {});
    const slugHint = h('p', { class: 'muted small' });
    const save = h('button', { class: 'primary' }, 'Add brand');
    return [
      h('div', { class: 'tight' },
        h('h1', {}, 'Add a brand'),
        h('p', { class: 'muted' }, 'Only the name is needed now. Nothing is sent until you turn the brand on.')),
      h('form', {
        class: 'panel stack',
        oninput() {
          unsaved = true;
          const slug = slugify(inputs.name.value);
          slugHint.textContent = slug ? `Its short name will be “${slug}”, which cannot be changed later.` : '';
        },
        async onsubmit(event) {
          event.preventDefault();
          const slug = slugify(inputs.name.value);
          if (slug.length < 2) return toast('Please use a longer name, with letters or numbers.', true);
          if (PAGES.includes(slug)) return toast('That name is taken by a page here. Please use another.', true);
          save.disabled = true;
          try {
            const filled = Object.entries(inputs).map(([name, input]) => [name, input.value.trim()]).filter(([, value]) => value);
            await api('POST', '', { slug, ...Object.fromEntries(filled) });
            toast('Brand added.');
            go(link(slug));
          } catch (error) {
            toast(error.message, true);
            save.disabled = false;
          }
        },
      },
      h('div', { class: 'fields' }, labels), slugHint, h('div', {}, save)),
    ];
  }

  // ─── The do-not-email list ────────────────────────────────────────────────

  const LIST_API = '/api/admin/do-not-email';

  async function doNotEmailPage(search = '') {
    const list = await request('GET', `${LIST_API}?limit=100&search=${encodeURIComponent(search)}`);
    const kinds = Object.entries(list.counts).map(([reason, n]) => `${n.toLocaleString()} ${LISTED[reason]?.[1] ?? words(reason).toLowerCase()}`);
    return [
      h('div', { class: 'tight' },
        h('h1', {}, 'Do-not-email list'),
        h('p', { class: 'muted' }, `No brand emails anyone on this list. ${list.total === 0 ? 'It is empty.' : `It has ${count(list.total, 'address', 'addresses')}: ${kinds.join(', ')}.`}`)),
      addToListForm(),
      h('section', { class: 'panel' },
        searchForm(search),
        list.entries.length === 0
          ? h('p', { class: 'muted' }, search ? `Nothing on the list matches “${search}”, so it can be emailed.` : 'Nobody is on it yet.')
          : h('ul', { class: 'emails sends' }, list.entries.map((entry) => h('li', {},
            h('span', { class: 'when muted small' }, dateText(entry.addedAt)),
            h('span', { class: 'tight' },
              h('div', { class: 'subject' }, entry.email),
              h('div', { class: 'subject muted small' }, `${LISTED[entry.reason]?.[0] ?? words(entry.reason)}${entry.why ? `: ${entry.why}` : ''}`)),
            entry.canRemove ? takeOffButton(entry.email) : h('span', {})))),
        list.matching > list.entries.length && h('p', { class: 'muted small more' }, `Showing the latest ${list.entries.length} of ${list.matching.toLocaleString()}. Search to find the others.`)),
    ];
  }

  function searchForm(search) {
    const input = h('input', { type: 'search', value: search, placeholder: 'An address or a domain', 'aria-label': 'Search the list' });
    return h('form', {
      class: 'row find',
      onsubmit(event) {
        event.preventDefault();
        const wanted = input.value.trim();
        // Not go(), which would throw away addresses typed above but not added yet.
        if (wanted === search) return;
        location.hash = wanted ? link('do-not-email', encodeURIComponent(wanted)) : link('do-not-email');
      },
    }, input, h('button', {}, 'Search'));
  }

  function addToListForm() {
    const emails = h('textarea', { rows: 3, required: true, placeholder: 'name@example.com' });
    const why = h('input', { maxlength: 200, placeholder: 'Closed down' });
    const save = h('button', { class: 'primary' }, 'Add to the list');
    return h('form', {
      class: 'panel stack',
      oninput() { unsaved = true; },
      async onsubmit(event) {
        event.preventDefault();
        save.disabled = true;
        try {
          const done = await request('POST', LIST_API, { emails: emails.value, why: why.value });
          toast([
            `${count(done.added, 'address', 'addresses')} added.`,
            done.alreadyListed > 0 && `${done.alreadyListed} already on the list.`,
            done.cancelled > 0 && `${count(done.cancelled, 'waiting email')} cancelled.`,
            done.notAddresses.length > 0 && `Not an address: ${done.notAddresses.slice(0, 3).join(', ')}.`,
          ].filter(Boolean).join(' '));
          go(link('do-not-email'));
        } catch (error) {
          toast(error.message, true);
          save.disabled = false;
        }
      },
    },
    h('h2', {}, 'Add someone'),
    h('div', { class: 'fields' },
      h('label', {}, 'Addresses', emails, h('span', { class: 'muted small' }, 'One or many, as you have them. Emails already waiting for them are cancelled.')),
      h('label', {}, 'Why', why, h('span', { class: 'muted small' }, 'Optional. A note for whoever looks here later.'))),
    h('div', {}, save));
  }

  function takeOffButton(email) {
    return button('Take off', async () => {
      const sure = await ask({
        title: `Take ${email} off the list?`,
        text: 'Every brand may then email this address again. Emails that were cancelled stay cancelled.',
        confirm: 'Take off the list', danger: true,
      });
      if (!sure) return;
      await request('POST', `${LIST_API}/remove`, { email });
      toast(`${email} is off the list.`);
      await render();
    }, 'plain');
  }

  // ─── Connection ───────────────────────────────────────────────────────────

  function connectionPanel(brand, origin) {
    const address = `${origin}/api/brands/${brand.slug}/events`;
    const example = [
      `curl -X POST ${address} \\`,
      '  -H "Authorization: Bearer YOUR_KEY" \\',
      '  -H "Content-Type: application/json" \\',
      '  -d \'{ "event": "user.signup", "id": "a-unique-id",',
      `        "timestamp": "${new Date().toISOString().slice(0, 19)}Z",`,
      '        "data": { "email": "sam@example.com", "firstName": "Sam" } }\'',
    ].join('\n');

    return h('section', { class: 'panel stack' },
      h('h2', {}, 'How we hear about signups and sales'),
      h('p', {}, `${brand.name}’s website or app tells this system when someone signs up, buys or cancels. That starts and stops the right emails. A developer sets it up with the address and key below.`),
      h('label', {}, 'Address', h('div', { class: 'secret' }, address)),
      h('div', { class: 'row' },
        brand.hasEventKey ? tag('Key created', 'good') : tag('No key yet', 'warn'),
        button(brand.hasEventKey ? 'Replace key' : 'Create key', async () => {
          if (brand.hasEventKey && !(await ask({
            title: 'Replace the key?', text: `The current key stops working at once, and ${brand.name} cannot report anything until it has the new one.`, confirm: 'Replace', danger: true,
          }))) return;
          newKey = { slug: brand.slug, key: (await api('POST', `/${brand.slug}/event-key`)).key };
          await render();
        })),
      newKey?.slug === brand.slug && h('div', { class: 'notice stack' },
        h('p', {}, 'Copy this key now. It is not shown again once you leave this page.'),
        h('div', { class: 'secret' }, newKey.key),
        button('Copy key', async () => { await navigator.clipboard.writeText(newKey.key); toast('Key copied.'); })),
      h('details', {}, h('summary', {}, 'Example for a developer'), h('pre', {}, example)));
  }

  // ─── A new series ─────────────────────────────────────────────────────────

  function newSeriesPage(brand) {
    const name = h('input', { required: true, maxlength: 60, placeholder: 'Welcome' });
    const event = h('select', {}, NEW_SERIES_EVENTS.map((id) => h('option', { value: id }, EVENTS[id])), h('option', { value: '' }, 'Something else…'));
    const custom = h('input', { placeholder: 'order.shipped', pattern: '[a-z][a-z0-9_]*(\\.[a-z0-9_]+)+', maxlength: 64 });
    const customField = h('label', { hidden: true }, 'Name of the event', custom, h('span', { class: 'muted small' }, 'As your developer sends it, such as order.shipped.'));
    event.addEventListener('change', () => { customField.hidden = event.value !== ''; custom.required = event.value === ''; });

    const rows = h('div', { class: 'stack' });
    const number = () => [...rows.children].forEach((row, index) => { row.firstChild.textContent = `Email ${index + 1}`; });
    function addRow() {
      const last = rows.lastElementChild?.querySelector('input');
      const row = h('div', { class: 'step' },
        h('strong', {}),
        h('input', { type: 'number', min: 0, max: 365, step: 'any', required: true, value: last ? Number(last.value) + 2 : 0, 'aria-label': 'Days after' }),
        h('span', { class: 'muted' }, 'days after it happens (0 is right away)'),
        h('button', { type: 'button', class: 'plain', onclick() { if (rows.children.length > 1) { row.remove(); number(); } } }, 'Remove'));
      rows.append(row);
      number();
    }
    addRow();
    const save = h('button', { class: 'primary' }, 'Add series');

    return [
      h('div', { class: 'tight' },
        h('a', { href: link(brand.slug, 'emails') }, `Back to ${brand.name}`),
        h('h1', {}, 'Add a series'),
        h('p', { class: 'muted' }, 'It starts off. Next you write each email, then turn it on.')),
      h('form', {
        class: 'panel stack',
        oninput() { unsaved = true; },
        async onsubmit(submitted) {
          submitted.preventDefault();
          const delays = [...rows.querySelectorAll('input')].map((input) => Number(input.value));
          if (delays.some((delay, index) => index > 0 && delay < delays[index - 1])) return toast('Each email has to come after the one before it.', true);
          save.disabled = true;
          try {
            // Keep clear of the brand's other emails, or two series would share one.
            const { emails } = await api('GET', `/${brand.slug}/emails`);
            const base = slugify(name.value) || 'series';
            let prefix = base;
            for (let n = 2; emails.some((email) => email.key.startsWith(`${prefix}-`)); n++) prefix = `${base}-${n}`;
            await api('POST', `/${brand.slug}/sequences`, {
              name: name.value.trim(),
              event: event.value || custom.value.trim(),
              steps: delays.map((delayDays, index) => ({ emailKey: `${prefix}-${index + 1}`, delayDays })),
            });
            toast('Series added. Now write its emails.');
            go(link(brand.slug, 'emails'));
          } catch (error) {
            toast(error.message, true);
            save.disabled = false;
          }
        },
      },
      h('div', { class: 'fields' }, h('label', {}, 'Name', name), h('label', {}, 'It starts', event), customField),
      h('h2', {}, 'Emails'), rows,
      h('div', {}, h('button', { type: 'button', onclick: addRow }, 'Add another email')),
      h('div', {}, save)),
    ];
  }

  // ─── Writing an email ─────────────────────────────────────────────────────

  const BUTTON_STYLE = 'display: inline-block; background: #2563eb; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 6px;';
  const PROMPT = 'Write your email here.';
  const BLANK = `<div style="font-family: -apple-system, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px;">
<p>Hi {{firstName|there}},</p>
<p>${PROMPT}</p>
<p style="margin-top: 24px; color: #666;">{{signOff}}</p>
{{unsubscribe}}
</div>`;

  async function emailPage(brand, emailKey) {
    const isVisibility = brand.slug === 'visibility';
    const path = `/${brand.slug}/emails/${emailKey}`;
    const [{ sequences }, saved] = await Promise.all([
      api('GET', `/${brand.slug}/sequences`),
      api('GET', path).catch((error) => {
        if (error.status === 404 && !isVisibility) return { source: 'missing', subject: '', html: BLANK, placeholders: ['email', 'brandName', 'signOff', 'unsubscribe'], earlier: [] };
        throw error;
      }),
    ]);
    const uses = sequences.flatMap((sequence) => sequence.steps
      .filter((step) => step.emailKey === emailKey)
      .map((step) => `${sequence.name}: ${eventText(sequence.event).toLowerCase()}, ${delayText(step.delayDays).toLowerCase()}`));

    const draft = { subject: saved.subject ?? '', html: saved.html, subjectEdited: isVisibility ? saved.subjectEdited : true };
    const content = () => ({ html: draft.html, ...(draft.subjectEdited ? { subject: draft.subject } : {}) });

    const subject = h('input', {
      value: draft.subject, maxlength: 160,
      oninput() { draft.subject = subject.value; draft.subjectEdited = true; changed(); },
    });

    // The preview is drawn by the server, so it is what would really be sent.
    const previewSubject = h('strong', {});
    const previewNote = h('p', { class: 'small', role: 'status' });
    const previewFrame = h('iframe', { class: 'canvas', sandbox: '', title: 'Preview of the email' });
    let previewTurn = 0;
    async function drawPreview() {
      const mine = ++previewTurn;
      try {
        const shown = await api('POST', `${path}/preview`, { ...content(), ...(draft.subject.trim() ? {} : { subject: '(no subject yet)' }) });
        if (mine !== previewTurn) return;
        previewSubject.textContent = shown.subject;
        previewFrame.srcdoc = shown.html;
        previewNote.textContent = shown.missing.length > 0
          ? `This email is only sent if ${brand.name} also tells us: ${shown.missing.map(words).join(', ')}.`
          : 'Shown with made-up details for “Sam”.';
      } catch (error) {
        if (mine === previewTurn) previewNote.textContent = error.message;
      }
    }

    let previewTimer = 0;
    function changed() {
      unsaved = true;
      saveButton.disabled = false;
      clearTimeout(previewTimer);
      previewTimer = setTimeout(drawPreview, 600);
    }

    const writer = bodyEditor({
      placeholders: [
        ...(isVisibility ? [] : ['firstName|there', 'companyName|your company']),
        ...saved.placeholders.filter((name) => !/Url$/.test(name)),
      ],
      links: isVisibility ? [] : [['{{appUrl}}', 'App or dashboard'], ['{{homeUrl}}', 'Home page'], ['{{pricingUrl}}', 'Pricing page']],
      onchange(html) { draft.html = html; changed(); },
    });
    writer.load(draft.html);

    const saveButton = button(saved.source === 'missing' ? 'Save email' : 'Save changes', async () => {
      if (draft.html.includes(PROMPT)) throw new Error('Replace “Write your email here.” with your own words first.');
      const result = await api('PUT', path, content());
      unsaved = false;
      toast(result.needsValues.length > 0
        ? `Saved. It is only sent if ${brand.name} also tells us: ${result.needsValues.map(words).join(', ')}.`
        : 'Saved.');
      await render();
    }, 'primary');

    const testTo = h('input', { type: 'email', placeholder: 'you@example.com', 'aria-label': 'Send a test to', class: 'push' });
    const testButton = button('Send a test', async () => {
      if (!testTo.value.trim() || !testTo.checkValidity()) throw new Error('Enter the address to send the test to.');
      const result = await api('POST', `${path}/test`, { ...content(), to: testTo.value.trim() });
      toast(result.sent ? `Test sent to ${result.to}.` : `${result.reason}.`, !result.sent);
    });

    const useVersion = (version) => {
      if (version.subject) {
        draft.subject = subject.value = version.subject;
        draft.subjectEdited = true;
      }
      draft.html = version.html;
      writer.load(version.html);
      changed();
      toast('Loaded. Save to start using it.');
    };

    // Disabled only once the page is on screen: button() enables it again after a click.
    saveButton.disabled = true;
    drawPreview();

    return [
      h('div', { class: 'tight' },
        h('a', { href: link(brand.slug, 'emails') }, `Back to ${brand.name}`),
        h('div', { class: 'row' }, h('h1', {}, words(emailKey)),
          saved.source === 'missing' ? tag('Not written', 'warn') : isVisibility && saved.source === 'edited' && tag('Edited')),
        uses.map((use) => h('p', { class: 'muted' }, use)),
        h('p', { class: 'muted small' }, 'Saving changes this email for everyone who has not had it yet.')),
      h('section', { class: 'panel' },
        h('div', { class: 'editor' },
          h('div', { class: 'stack' },
            h('label', {}, 'Subject', subject,
              saved.subjectVaries && h('span', { class: 'muted small' }, 'This email tries out several subjects. If you change this, everyone gets yours.'),
              !isVisibility && h('span', { class: 'muted small' }, 'To use someone’s name, type {{firstName|there}}. “there” is used when we do not know it.')),
            h('div', {}, writer.element)),
          h('div', { class: 'preview stack' },
            h('div', { class: 'tight' }, h('p', { class: 'muted small' }, 'How it will look'), previewSubject),
            previewFrame, previewNote)),
        h('div', { class: 'bar row' },
          saveButton,
          saved.source === 'edited' && saved.hasBuiltIn && button('Go back to the original', async () => {
            const sure = await ask({ title: 'Go back to the original email?', text: 'Your version stays under “Earlier versions”.', confirm: 'Go back', danger: true });
            if (!sure) return;
            await api('DELETE', path);
            unsaved = false;
            toast('The original is back in use.');
            await render();
          }),
          testTo, testButton)),
      saved.earlier.length > 0 && h('details', { class: 'panel' },
        h('summary', {}, `Earlier versions (${saved.earlier.length})`),
        h('ul', { class: 'stack' }, saved.earlier.map((version) => h('li', {},
          `${dateText(version.savedAt)}: ${version.subject ?? 'subject unchanged'} `,
          button('Use this version', () => useVersion(version), 'plain'))))),
    ];
  }

  /**
   * Edit an email's body as it looks, or as HTML. Placeholders such as
   * {{firstName}} show as labels and are put back unchanged. Until something is
   * typed, the original HTML is not touched.
   */
  function bodyEditor({ placeholders, links, onchange }) {
    let html = '';
    let asHtml = false;
    // Same-origin so this page can edit it, but without scripts.
    const frame = h('iframe', { class: 'canvas', sandbox: 'allow-same-origin', title: 'Email text' });
    const source = h('textarea', { class: 'canvas', spellcheck: 'false', 'aria-label': 'Email as HTML', oninput() { html = source.value; onchange(html); } });
    const insert = h('select', { 'aria-label': 'Insert', onchange() { addPlaceholder(insert.value); insert.value = ''; } });
    const area = h('div', {}, frame);
    const tool = (text, action, label) => h('button', {
      type: 'button', title: label, 'aria-label': label,
      onmousedown: (event) => event.preventDefault(),
      onclick: action,
    }, text);
    const writing = [
      tool('Bold', () => command('bold')),
      tool('Italic', () => command('italic')),
      tool('List', () => command('insertUnorderedList')),
      tool('Link', addLink),
      tool('Button', addButton),
      insert,
    ];
    const toggle = h('button', { type: 'button', class: 'push', onclick: () => show(!asHtml) }, 'Edit as HTML');
    const element = h('div', {}, h('div', { class: 'tools' }, writing, toggle), area);

    const doc = () => frame.contentDocument;
    const nameOf = (raw) => LABELS[raw] ?? words(raw);

    function label(raw, name) {
      const el = doc().createElement('span');
      el.dataset.placeholder = raw;
      el.contentEditable = 'false';
      el.textContent = nameOf(name);
      el.title = raw;
      return el;
    }

    /** {{name}} in the text becomes a label. Ones inside links stay as they are. */
    function showLabels() {
      const walker = doc().createTreeWalker(doc().body, NodeFilter.SHOW_TEXT);
      const texts = [];
      while (walker.nextNode()) texts.push(walker.currentNode);
      for (const node of texts) {
        const found = [...node.data.matchAll(PLACEHOLDER)];
        if (found.length === 0) continue;
        const parts = doc().createDocumentFragment();
        let at = 0;
        for (const match of found) {
          parts.append(node.data.slice(at, match.index), label(match[0], match[1]));
          at = match.index + match[0].length;
        }
        parts.append(node.data.slice(at));
        node.replaceWith(parts);
      }
    }

    function read() {
      const copy = doc().body.cloneNode(true);
      copy.querySelectorAll('[data-placeholder]').forEach((el) => el.replaceWith(el.dataset.placeholder));
      return copy.innerHTML;
    }

    function edited() {
      html = read();
      onchange(html);
    }

    function draw() {
      const { body } = doc();
      body.innerHTML = html;
      showLabels();
      body.contentEditable = 'true';
      doc().execCommand('defaultParagraphSeparator', false, 'p');
    }

    frame.addEventListener('load', () => {
      doc().addEventListener('input', edited);
      // Text copied from a web page or Word brings hidden formatting that breaks in email.
      doc().addEventListener('paste', (event) => {
        event.preventDefault();
        doc().execCommand('insertText', false, event.clipboardData.getData('text/plain'));
      });
      doc().addEventListener('drop', (event) => event.preventDefault());
      // A triple click also selects the start of the next line, so typing would join the two.
      doc().addEventListener('click', (event) => {
        const line = event.detail === 3 && event.target.closest('p, li, h1, h2, h3, td');
        if (line) doc().getSelection().selectAllChildren(line);
      });
      draw();
    });
    frame.srcdoc = `<!DOCTYPE html><html lang="en"><head><style>
      body { margin: 0; outline: none; min-height: 100vh; font-family: sans-serif; }
      [data-placeholder] { background: #e8eefc; color: #1e3a8a; border-radius: 4px; padding: 1px 5px; font-size: .92em; }
    </style></head><body></body></html>`;

    function command(name, value) {
      frame.contentWindow.focus();
      doc().execCommand(name, false, value);
    }

    /** The dialog takes the focus, so remember where the writer was. */
    async function askHere(question) {
      const selection = doc().getSelection();
      const range = selection.rangeCount > 0 ? selection.getRangeAt(0).cloneRange() : null;
      const answer = await ask(question);
      frame.contentWindow.focus();
      if (range) {
        selection.removeAllRanges();
        selection.addRange(range);
      }
      return answer;
    }

    function destination(current = '') {
      const known = links.some(([value]) => value === current);
      const other = urlInput({ value: known ? '' : current });
      const choice = h('select', {}, links.map(([value, text]) => h('option', { value }, text)), h('option', { value: '' }, 'Another address'));
      choice.value = known || !current ? (known ? current : links[0]?.[0] ?? '') : '';
      const sync = () => { other.parentElement.hidden = choice.value !== ''; other.required = choice.value === ''; };
      choice.addEventListener('change', sync);
      queueMicrotask(sync);
      return [
        ...(links.length > 0 ? [{ name: 'choice', label: 'Goes to', input: choice }] : []),
        { name: 'other', label: 'Address', input: other },
      ];
    }

    async function addLink() {
      const selection = doc().getSelection();
      const node = selection.anchorNode;
      const existing = (node?.nodeType === 1 ? node : node?.parentElement)?.closest('a');
      if (!existing && (selection.rangeCount === 0 || selection.isCollapsed)) return toast('Select the words to turn into a link first.', true);
      const answer = await askHere({ title: existing ? 'Change this link' : 'Add a link', confirm: 'Save link', fields: destination(existing?.getAttribute('href')) });
      if (!answer) return;
      const href = answer.choice || answer.other;
      if (existing) {
        existing.setAttribute('href', href);
        edited();
      } else {
        command('createLink', href);
      }
    }

    async function addButton() {
      const answer = await askHere({
        title: 'Add a button', confirm: 'Add button',
        fields: [{ name: 'text', label: 'Words on the button', input: h('input', { required: true, maxlength: 80 }) }, ...destination()],
      });
      if (!answer) return;
      // Added directly: the browser's own insert command rewrites the styles.
      const line = h('p', {}, h('a', { href: answer.choice || answer.other, style: BUTTON_STYLE }, answer.text));
      placeCursor();
      const selection = doc().getSelection();
      const at = selection.anchorNode;
      const block = (at.nodeType === 1 ? at : at.parentElement).closest('p, ul, ol, table, h1, h2, h3');
      if (block) block.after(line);
      else selection.getRangeAt(0).insertNode(line);
      selection.selectAllChildren(line);
      selection.collapseToEnd();
      edited();
    }

    function addPlaceholder(raw) {
      if (!raw) return;
      placeCursor();
      command('insertHTML', label(`{{${raw}}}`, raw.split('|')[0]).outerHTML);
    }

    /** Before anything has been clicked, use the end of the text. */
    function placeCursor() {
      const selection = doc().getSelection();
      if (selection.rangeCount > 0) return;
      selection.selectAllChildren(doc().body.querySelector('p:last-of-type') ?? doc().body);
      selection.collapseToEnd();
    }

    function show(html_) {
      if (!html_ && isWholePage()) return toast('This email is a complete web page, so it can only be edited as HTML.', true);
      asHtml = html_;
      toggle.textContent = asHtml ? 'Back to writing' : 'Edit as HTML';
      writing.forEach((el) => { el.hidden = asHtml; });
      source.value = html;
      // Moving a frame reloads it, and that draws the current text again.
      area.replaceChildren(asHtml ? source : frame);
    }

    // The visual editor holds what goes inside <body>, so it would drop the rest.
    const isWholePage = () => /<(html|head|body)\b/i.test(html);

    return {
      element,
      load(next) {
        html = next;
        const names = [...new Set([...placeholders, ...[...html.matchAll(PLACEHOLDER)].map((match) => match[0].slice(2, -2).trim())])]
          .filter((raw, index, all) => all.findIndex((other) => other.split('|')[0] === raw.split('|')[0]) === index);
        insert.replaceChildren(h('option', { value: '' }, 'Insert…'), ...names.map((raw) => h('option', { value: raw }, nameOf(raw.split('|')[0]))));
        if (isWholePage()) show(true);
        else if (asHtml) source.value = html;
        else if (doc()?.body?.isContentEditable) draw();
      },
    };
  }

  render();
})();
