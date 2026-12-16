import { createApp, reactive, ref, computed } from "https://unpkg.com/vue@3/dist/vue.esm-browser.prod.js"
import cds from './cap.js'

const { GET, POST } = cds.connect.to ('/rest/browse')
const admin = cds.connect.to ('/rest/admin') // AdminService, requires role 'admin'
const $ = s => document.querySelector (s)

createApp ({ setup() {

  const stars = [ '☆☆☆☆☆', '★☆☆☆☆', '★★☆☆☆', '★★★☆☆', '★★★★☆', '★★★★★' ]
  const books = ref([]), details = ref()
  const order = reactive({ quantity:1 })
  const view = ref('catalog')            // 'catalog' | 'inventory'
  const inventory = ref([])              // rows: { ID, title, author, stock, price, currency, _stock, _price, _msg, _failed }
  const user = ref(), userDialog = ref()
  const local = computed (() => user.value?.origin === 'mocked')
  const isAdmin = computed (() => !!user.value?.roles?.includes('admin'))
  const userLabel = computed (() => {
    const u = user.value; if (!u) return ''
    return `${u.email || u.id}${u.origin ? ` (${u.origin})` : ''}`
  })

  // Current user incl. identity provider and roles, see srv/user-service.cds
  cds.connect.to ('/rest/user') .GET ('me()') .then (u => user.value = u) .catch (e => console.warn ('user info not available:', e.message))

  const methods = {

    showUser() { userDialog.value.showModal() },

    /** Central logout via approuter (ends approuter + XSUAA/IdP session); switch=true goes straight back to login */
    logoff (switchUser) {
      location.href = '/do/logout' + (switchUser ? '?switch=1' : '')
    },

    show (v) {
      view.value = v
      if (v === 'inventory') methods.loadInventory()
      else methods.fetch()
    },

    async fetch (terms) {
      let q = `ListOfBooks`
      if (terms) q += `?$search=${encodeURIComponent(terms)}`
      books.value = await GET(q)
    },

    async inspect (index) {
      const {ID} = details.value = books.value [index]
      let { descr, stock } = await GET `Books/${ID}?$select=descr,stock`
      details.value.descr = descr
      details.value.stock = stock
      setTimeout (()=> $('form.order > input')?.focus(), 11) // focus input field after rendering
      order.succeeded = order.failed = undefined // reset messages displayed before
    },

    async submitOrder() {
      order.succeeded = order.failed = undefined // reset messages displayed before
      try {
        const { ID:book } = details.value, { quantity } = order
        const { stock } = await POST (`submitOrder`, { book, quantity })
        order.succeeded = `Successfully ordered ${quantity} item(s).`
        details.value.stock = stock
      } catch (e) {
        order.failed = e.message
      }
    },

    // ---- Inventory (admin only) ------------------------------------------

    async loadInventory (terms) {
      let q = `ListOfBooks?$orderby=title`
      if (terms) q += `&$search=${encodeURIComponent(terms)}`
      const rows = await GET(q)
      inventory.value = rows.map (b => ({ ...b, _stock: b.stock, _price: b.price }))
    },

    dirty (row) {
      return Number(row._stock) !== row.stock || Number(row._price) !== Number(row.price)
    },

    /** PATCH /rest/admin/Books/<ID> { stock, price } — validated by srv/admin-constraints.cds */
    async saveRow (row) {
      row._msg = row._failed = undefined
      try {
        const stock = Number(row._stock), price = Number(row._price)
        if (!Number.isInteger(stock)) throw new Error ('Stock must be a whole number')
        const changes = {} // send only what changed, so unrelated constraints don't block a stock update
        if (stock !== row.stock) changes.stock = stock
        if (price !== Number(row.price)) changes.price = price
        const res = await admin.PATCH (`Books/${row.ID}`, changes)
        row.stock = res.stock ?? stock
        row.price = res.price ?? price
        row._stock = row.stock; row._price = row.price
        row._msg = 'Saved'
      } catch (e) {
        row._failed = true
        row._msg = e.message
      }
    },

    adjust (row, delta) {
      row._stock = Math.max (0, Number(row._stock || 0) + delta)
    },
  }

  return { books, details, order, stars, view, inventory, user, userDialog, userLabel, local, isAdmin, ...methods }

}}) .mount('#app') .fetch() // initially fill list of books
$('#app input[type=text]')?.focus()
