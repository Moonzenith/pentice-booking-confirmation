const REFRESH_MS = 1000;

async function loadAsset(name) {
  const url = new URL(name, import.meta.url);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not load ${url.pathname} (${response.status})`);
  return response.text();
}

// Load once before registering the component.
const [html, css] = await Promise.all([loadAsset('./booking-demo.html'), loadAsset('./booking-demo.css')]);
const template = document.createElement('template');
template.innerHTML = html; // Local template only; API values are rendered as text.
const styles = new CSSStyleSheet();
styles.replaceSync(css);

async function api(path, method = 'GET', payload) {
  let response;
  try {
    response = await fetch(path, {
      method,
      cache: 'no-store',
      headers: payload ? { 'content-type': 'application/json' } : undefined,
      body: payload ? JSON.stringify(payload) : undefined,
    });
  } catch {
    throw new Error('Could not reach the server.');
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = body.issues?.join('; ') ?? body.error ?? 'unexpected response';
    throw new Error(`Request failed (${response.status}): ${detail}`);
  }
  return { status: response.status, body };
}

class BookingDemo extends HTMLElement {
  #timer;
  #connectionVersion = 0;
  #controlsVersion = 0;
  #shownInbox = '';

  connectedCallback() {
    if (!this.shadowRoot) {
      const root = this.attachShadow({ mode: 'open' });
      root.adoptedStyleSheets = [styles];
      root.append(template.content.cloneNode(true));
      this.#find('form').addEventListener('submit', (event) => {
        event.preventDefault();
        this.#submitBooking(event.target, event.submitter);
      });
      for (const box of this.shadowRoot.querySelectorAll('[type=checkbox]')) {
        box.addEventListener('change', () => this.#setControl(box));
      }
    }
    this.#refreshLoop();
  }

  disconnectedCallback() {
    this.#connectionVersion++; // Ignore late responses after disconnect or reconnect.
    clearTimeout(this.#timer);
  }

  #find(selector) {
    return this.shadowRoot.querySelector(selector);
  }

  async #submitBooking(form, button) {
    const status = this.#find('#booking-status');
    const error = this.#find('#booking-error');
    status.textContent = '';
    error.textContent = '';
    button.disabled = true;
    try {
      const reservationId = form.elements.reservationId.value.trim();
      const contact = { channel: form.elements.channel.value, guestContact: form.elements.guestContact.value };
      if (button.name === 'update') {
        const { body } = await api(`/bookings/${encodeURIComponent(reservationId)}/contact`, 'PUT', contact);
        status.textContent = `The pending confirmation for ${body.reservationId} will go to the new contact on the next attempt.`;
        return;
      }
      const reply = await api('/bookings', 'POST', { reservationId, ...contact });
      status.textContent = reply.status === 201
        ? `${reply.body.reservationId} was booked. Its code will appear in the guest inbox once delivered.`
        : `${reply.body.reservationId} was already booked with the same data. Nothing new was created.`;
    } catch (failure) {
      error.textContent = failure.message;
    } finally {
      button.disabled = false;
    }
  }

  async #setControl(box) {
    const error = this.#find('#controls-error');
    error.textContent = '';
    box.disabled = true;
    this.#controlsVersion++;
    try {
      const { body } = await api('/guest/controls', 'PUT', { [box.name]: box.checked });
      this.#showControls(body);
    } catch (failure) {
      box.checked = !box.checked;
      error.textContent = failure.message;
    } finally {
      this.#controlsVersion++;
      box.disabled = false;
    }
  }

  async #refreshLoop() {
    const connectionVersion = this.#connectionVersion;
    const controlsVersion = this.#controlsVersion;
    const connection = this.#find('#connection');
    try {
      const [inbox, controls] = await Promise.all([api('/guest/inbox'), api('/guest/controls')]);
      if (connectionVersion !== this.#connectionVersion) return;
      this.#showInbox(inbox.body.confirmations);
      // Do not apply a stale controls read after an edit.
      if (controlsVersion === this.#controlsVersion) this.#showControls(controls.body);
      if (connection.textContent) connection.textContent = '';
    } catch (failure) {
      if (connectionVersion !== this.#connectionVersion) return;
      const message = `Inbox not up to date. ${failure.message}`;
      if (connection.textContent !== message) connection.textContent = message;
    }
    this.#timer = setTimeout(() => this.#refreshLoop(), REFRESH_MS);
  }

  #showControls(controls) {
    for (const name of ['offline', 'dropNextAck']) this.#find(`[name=${name}]`).checked = controls[name];
  }

  #showInbox(confirmations) {
    const serialized = JSON.stringify(confirmations);
    if (serialized === this.#shownInbox) return;
    this.#shownInbox = serialized;
    this.#find('#inbox-empty').hidden = confirmations.length > 0;
    this.#find('table').hidden = confirmations.length === 0;
    this.#find('tbody').replaceChildren(...confirmations.map(({ reservationId, code, channel, guestContact, receivedAt }) => {
      const link = document.createElement('a');
      link.href = `/${encodeURIComponent(code)}`;
      link.textContent = code;
      const row = document.createElement('tr');
      const sentTo = channel ? `${channel}: ${guestContact}` : 'not recorded';
      for (const content of [reservationId, link, sentTo, new Date(receivedAt).toLocaleString()]) {
        const cell = document.createElement('td');
        cell.append(content);
        row.append(cell);
      }
      return row;
    }));
  }
}

customElements.define('booking-demo', BookingDemo);
