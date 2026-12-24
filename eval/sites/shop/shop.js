// Northwind Store (fake test shop). Shared data, cart and page rendering.
// Cart lives in localStorage; every change also posts a snapshot to /api/record/cart
// as { snapshot: "SKUxQTY,SKUxQTY" } (lines sorted by sku) so the benchmark can check it.
var PRODUCTS = [
  { sku: "LAMP-AUR", name: "Aurora Desk Lamp", category: "Lighting", price: 34.99, stock: true, blurb: "Adjustable brass arm, warm LED, touch dimmer." },
  { sku: "LAMP-NOVA", name: "Nova Floor Lamp", category: "Lighting", price: 89.00, stock: true, blurb: "Tall linen shade on a slim oak stand." },
  { sku: "LAMP-PEB", name: "Pebble Night Light", category: "Lighting", price: 12.50, stock: true, blurb: "Soft glow, rechargeable, fits in a palm." },
  { sku: "LAMP-ARC", name: "Arc Pendant Light", category: "Lighting", price: 64.00, stock: false, blurb: "Spun aluminium pendant with a 2 m cord." },
  { sku: "KIT-SPN", name: "Bamboo Spoon Set", category: "Kitchen", price: 6.99, stock: false, blurb: "Five bamboo spoons for everyday cooking." },
  { sku: "KIT-OIL", name: "Olive Oil Cruet", category: "Kitchen", price: 9.49, stock: true, blurb: "Glass cruet with a drip-free spout." },
  { sku: "KIT-MUG", name: "Stoneware Mug Set", category: "Kitchen", price: 18.00, stock: true, blurb: "Four speckled mugs, 350 ml each." },
  { sku: "KIT-KTL", name: "Copper Kettle", category: "Kitchen", price: 42.00, stock: true, blurb: "Stovetop kettle with a whistling spout." },
  { sku: "TEX-PIL", name: "Linen Throw Pillow", category: "Textiles", price: 24.00, stock: true, blurb: "Stonewashed linen cover with feather insert." },
  { sku: "TEX-BLK", name: "Wool Blanket", category: "Textiles", price: 72.00, stock: true, blurb: "Heavy merino throw, 130 x 180 cm." },
  { sku: "TEX-RUG", name: "Jute Rug", category: "Textiles", price: 55.00, stock: false, blurb: "Hand-braided natural jute, 120 x 170 cm." },
  { sku: "TEX-TWL", name: "Waffle Towel Set", category: "Textiles", price: 29.50, stock: true, blurb: "Two bath towels and two hand towels." },
  { sku: "SHOE-TRX", name: "Trail Runner X", category: "Footwear", price: 119.00, stock: true, blurb: "Grippy trail shoe with a rock plate." },
  { sku: "SHOE-CAN", name: "Canvas Slip-On", category: "Footwear", price: 39.00, stock: true, blurb: "Light canvas upper, rubber sole." },
  { sku: "SHOE-BOO", name: "Chelsea Boot", category: "Footwear", price: 129.00, stock: true, blurb: "Waxed leather with elastic sides." },
  { sku: "SHOE-SLP", name: "Felt Slippers", category: "Footwear", price: 22.00, stock: true, blurb: "Boiled wool felt with a suede sole." }
];
var CATEGORIES = ["Lighting", "Kitchen", "Textiles", "Footwear"];

function money(n) { return "$" + n.toFixed(2); }
function bySku(sku) { return PRODUCTS.find(function (p) { return p.sku === sku; }); }
function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }

function getCart() {
  try { return JSON.parse(localStorage.getItem("nw-cart") || "{}"); } catch (e) { return {}; }
}
function cartSnapshot(cart) {
  return Object.keys(cart).sort().filter(function (k) { return cart[k] > 0; }).map(function (k) { return k + "x" + cart[k]; }).join(",");
}
function setCart(cart) {
  Object.keys(cart).forEach(function (k) { if (!(cart[k] > 0)) delete cart[k]; });
  localStorage.setItem("nw-cart", JSON.stringify(cart));
  fetch("/api/record/cart", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ snapshot: cartSnapshot(cart) }) }).catch(function () {});
  renderCartCount();
}
function cartCount() {
  var c = getCart(); return Object.keys(c).reduce(function (s, k) { return s + c[k]; }, 0);
}
function renderCartCount() {
  var el = document.getElementById("cart-count");
  if (el) el.textContent = String(cartCount());
}

function header() {
  var nav = CATEGORIES.map(function (c) { return '<a href="/shop/category.html?c=' + c + '">' + c + "</a>"; }).join("");
  return '<header class="top"><a class="brand" href="/shop/">Northwind Store</a>' +
    '<form class="search" action="/shop/category.html" method="get"><input name="q" type="search" placeholder="Search products" aria-label="Search products"><button type="submit">Search</button></form>' +
    '<a class="cart" href="/shop/cart.html">Cart (<span id="cart-count">0</span>)</a></header>' +
    '<nav class="cats">' + nav + '<a href="/shop/pricematch.html">Price match</a></nav>';
}

function card(p) {
  return '<li class="card"><a href="/shop/product.html?sku=' + p.sku + '"><div class="thumb" aria-hidden="true"></div><h3>' + esc(p.name) + '</h3></a>' +
    '<p class="price">' + money(p.price) + '</p><p class="' + (p.stock ? "in" : "out") + '">' + (p.stock ? "In stock" : "Out of stock") + "</p></li>";
}

function mount(html) {
  document.getElementById("app").innerHTML = header() + '<main>' + html + '</main><footer>Northwind Store is a test shop. Nothing here is real.</footer>';
  renderCartCount();
}
