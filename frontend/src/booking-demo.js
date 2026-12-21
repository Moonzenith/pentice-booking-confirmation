class BookingDemo extends HTMLElement {
  connectedCallback() {
    if (this.shadowRoot) return;
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = '<main><h1>Booking Confirmation Delivery</h1><p>Demo scaffold</p></main>';
  }
}

customElements.define('booking-demo', BookingDemo);
