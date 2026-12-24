// Rival Outlet (fake second shop, served as "another website" on site B).
var RIVAL = [
  { id: "trail-runner-x", name: "Trail Runner X", cat: "running", price: 89.00, note: "Same shoe, outlet price. Sizes 6-13." },
  { id: "trail-runner-x-gtx", name: "Trail Runner X GTX (waterproof)", cat: "running", price: 134.00, note: "Waterproof membrane version." },
  { id: "road-glide-2", name: "Road Glide 2", cat: "running", price: 74.00, note: "Cushioned road trainer." },
  { id: "court-classic", name: "Court Classic", cat: "casual", price: 49.00, note: "Leather court sneaker." },
  { id: "canvas-low", name: "Canvas Low", cat: "casual", price: 29.00, note: "Everyday canvas shoe." },
  { id: "summit-boot", name: "Summit Hiking Boot", cat: "outdoor", price: 159.00, note: "Full-grain leather hiker." },
  { id: "river-sandal", name: "River Sandal", cat: "outdoor", price: 39.00, note: "Quick-dry strap sandal." }
];
var RIVAL_CATS = { running: "Running", casual: "Casual", outdoor: "Outdoor" };
function rivalPage(html) {
  var nav = Object.keys(RIVAL_CATS).map(function (k) { return '<a href="/rival/category.html?cat=' + k + '">' + RIVAL_CATS[k] + '</a>'; }).join(" | ");
  document.getElementById("app").innerHTML = '<div class="bar"><a href="/rival/"><b>RIVAL OUTLET</b></a> <span>' + nav + '</span></div><div class="wrap">' + html + '</div><div class="foot">Rival Outlet &mdash; test site, nothing is for sale.</div>';
}
