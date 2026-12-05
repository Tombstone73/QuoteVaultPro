// AST-only corpus. Never launched or imported.
const router = express.Router();
router.get(['/items/:id', '/legacy/:id'], staff, readItem);
router.patch('/items/:id', staff, (req, res) => res.json(updateItem(req.body)));
router.post('/items/action', staff, req => applyAction(inboundOrderBulkActionSchema.parse(req.body)));
router.get(dynamicPath(), staff, undecided);
app.use('/api', router);
