/** Inventory + purchase order screens (Server Components). Route table: "inventory" + rest segments. */
import type { ReactNode } from "react";
import type { ModuleContext } from "@one/contract";
import { Badge, Button, EmptyState, Field, Input, Select, Textarea, Checkbox } from "@one/ui";
import type { PageArgs } from "../../server/area.ts";
import { PERM } from "../../server/permissions.ts";
import { getBooks, listAccounts, listTaxRates, taxRatesById } from "../../server/books.ts";
import { editorData, partyOptions } from "../../server/editor.ts";
import { getItem } from "../../server/stock.ts";
import { isUuid, NotFoundError, today, tx } from "../../server/util.ts";
import { DetailList, FormGrid, HeaderActions, Hint, ListTable, Screen, SearchBar, Section, sp, Stat, StatGrid, StatusBadge, statusTabs } from "../../ui/kit.tsx";
import { OpButton, OpForm } from "../../ui/OpForm.tsx";
import { LineEditor, type EditorLine } from "../../ui/LineEditor.tsx";
import { dateLabel, majorString, money, qty } from "../../ui/fmt.ts";
import { billsForPo, getPo, itemDetail, itemsPageData, lastSuppliers, listItems, listLocations, listPos, lowStockCount, poCounts, poLines, poTotals } from "./data.ts";
import { itemTab, MOVEMENT_LABEL, pickSupplier, remainingQty, reorderQty, unbilledQty } from "./helpers.ts";

function ws(ctx: ModuleContext) {
  return ctx.workspace.slug;
}

function crumbs(ctx: ModuleContext, ...more: { label: string; href?: string }[]) {
  return [{ label: "Inventory", href: ctx.href("inventory") }, ...more];
}

/* ───────── items list ───────── */

/** Words shown only in the two-line card row (the table header already says it when main is wide). */
const onPhone = (t: string) => <span className="@lg/main:hidden">{t} </span>;

async function itemsPage({ ctx, searchParams }: PageArgs) {
  ctx.requirePermission(PERM.inventoryView);
  const tab = itemTab(sp(searchParams, "status"));
  const q = sp(searchParams, "q") ?? "";
  const { items, low, books } = await tx(ctx, (sql) => itemsPageData(sql, ctx, { tab, q }));
  const base = ctx.href("inventory");
  const canManage = ctx.can(PERM.inventoryManage);
  const canBuy = ctx.can(PERM.purchaseManage);
  const cur = books.baseCurrency;
  return (
    <Screen
      title="Inventory"
      breadcrumbs={[{ label: "Operations", href: ctx.href() }, { label: "Inventory" }]}
      description="What you stock and sell, how much is on hand, and what it's worth."
      // N-E1: one inline row on phone, primary first; Locations folds into More when Purchase orders is shown.
      actions={
        <HeaderActions
          primary={canManage ? <Button href={ctx.href("inventory", "items", "new")} icon="plus">New item</Button> : null}
          secondaries={[
            canBuy ? <Button key="po" href={ctx.href("inventory", "purchase-orders")} variant="secondary" icon="truck">Purchase orders</Button> : null,
            !canBuy ? <Button key="loc" href={ctx.href("inventory", "locations")} variant="secondary" icon="warehouse">Locations</Button> : null,
          ]}
          more={canBuy ? [{ label: "Locations", href: ctx.href("inventory", "locations"), icon: "warehouse" }] : []}
        />
      }
      tabs={statusTabs(base, tab, [
        { value: "", label: "All" },
        { value: "low", label: "Low stock", count: low },
        { value: "services", label: "Services" },
        { value: "archived", label: "Archived" },
      ])}
    >
      {tab === "low" && items.length && canBuy ? (
        <div>
          <Button href={`${ctx.href("inventory", "purchase-orders", "new")}?reorder=1`} icon="shopping-cart">Reorder low items</Button>
        </div>
      ) : null}
      <SearchBar action={base} q={q} keep={{ status: tab || undefined }} placeholder="Search by name or SKU" label="Search items" />
      <ListTable
        columns={[
          { header: "Item" },
          { header: "SKU", hideOnMobile: true },
          { header: "On hand", align: "right" },
          { header: "Reorder at", align: "right", hideOnMobile: true },
          { header: "Value", align: "right" },
        ]}
        rows={items.map((it) => ({
          key: it.id,
          href: ctx.href("inventory", "items", it.id),
          cells: [
            <span key="n" className="inline-flex flex-wrap items-center gap-2">
              {it.name}
              {it.low ? <Badge tone="warning">Low stock</Badge> : null}
              {it.kind === "service" ? <Badge>Service</Badge> : null}
            </span>,
            it.sku,
            it.kind === "stock" ? <span key="o">{`${qty(it.onHand)} ${it.unit}${it.onHand === 1 ? "" : "s"}`}{onPhone(" on hand")}</span> : null,
            it.reorderPoint === null ? null : <span key="r">{onPhone("Reorder at")}{qty(it.reorderPoint)}</span>,
            it.kind === "stock" ? money(it.stockValue, cur) : "—",
          ],
        }))}
        empty={
          q || tab ? (
            <EmptyState icon="search" title={tab === "low" && !q ? "Nothing is running low" : "No items match"} description={tab === "low" && !q ? "Items show here when stock falls to their reorder point." : undefined} />
          ) : (
            <EmptyState
              icon="package"
              title="Add your first item"
              description="Products you stock and services you sell. Stock items track quantity and value."
              action={canManage ? <Button href={ctx.href("inventory", "items", "new")} icon="plus">New item</Button> : undefined}
            />
          )
        }
      />
    </Screen>
  );
}

/* ───────── item form ───────── */

async function itemFormPage({ ctx }: PageArgs, itemId: string | null) {
  ctx.requirePermission(PERM.inventoryManage);
  const data = await tx(ctx, async (sql) => {
    const item = itemId ? await getItem(sql, ctx, itemId) : null;
    if (itemId && !item) throw new NotFoundError("Item");
    return {
      item,
      books: await getBooks(sql, ctx),
      taxes: await listTaxRates(sql, ctx),
      accounts: await listAccounts(sql, ctx),
      locations: await listLocations(sql, ctx),
      day: await today(ctx),
    };
  });
  const { item, books, taxes, accounts, locations } = data;
  const cur = books.baseCurrency;
  const taxOpts = [{ value: "", label: "No tax" }, ...taxes.map((t) => ({ value: t.id, label: t.name }))];
  const income = accounts.filter((a) => a.type === "income").map((a) => ({ value: a.id, label: `${a.code} ${a.name}` }));
  const expense = [{ value: "", label: "Choose on each bill" }, ...accounts.filter((a) => a.type === "expense").map((a) => ({ value: a.id, label: `${a.code} ${a.name}` }))];
  const sales = accounts.find((a) => a.code === "4000");
  return (
    <Screen
      title={item ? `Edit ${item.name}` : "New item"}
      width="narrow"
      breadcrumbs={crumbs(ctx, ...(item ? [{ label: item.name, href: ctx.href("inventory", "items", item.id) }, { label: "Edit" }] : [{ label: "New item" }]))}
    >
      <Section>
        <OpForm ws={ws(ctx)} op="item.save" submitLabel={item ? "Save item" : "Create item"} fields={{ id: item?.id }}>
          <FormGrid>
            <Field label="Name" htmlFor="name"><Input name="name" required maxLength={200} defaultValue={item?.name} placeholder="Printed poster A2" /></Field>
            <Field label="SKU" htmlFor="sku" hint="Your own code for this item. Must be unique."><Input name="sku" required maxLength={60} defaultValue={item?.sku} placeholder="POS-A2" /></Field>
            <Field label="Type" htmlFor="kind" hint="Stock items track quantity and value. Services don't.">
              <Select name="kind" defaultValue={item?.kind ?? "stock"} options={[{ value: "stock", label: "Stock item" }, { value: "service", label: "Service" }]} />
            </Field>
            <Field label="Unit" htmlFor="unit" hint="How you count it: unit, box, sheet, hour."><Input name="unit" maxLength={30} defaultValue={item?.unit ?? "unit"} /></Field>
            <Field label="Sale price" htmlFor="salePrice" hint={`Per unit, ${cur}`}><Input name="salePrice" inputMode="decimal" placeholder="0.00" defaultValue={item ? majorString(item.salePrice, cur) : ""} /></Field>
            <Field label="Sales tax" htmlFor="saleTaxRateId"><Select name="saleTaxRateId" defaultValue={item?.saleTaxRateId ?? ""} options={taxOpts} /></Field>
            <Field label="Purchase price" htmlFor="purchasePrice" hint={`What you usually pay per unit, ${cur}`}><Input name="purchasePrice" inputMode="decimal" placeholder="0.00" defaultValue={item ? majorString(item.purchasePrice, cur) : ""} /></Field>
            <Field label="Purchase tax" htmlFor="purchaseTaxRateId"><Select name="purchaseTaxRateId" defaultValue={item?.purchaseTaxRateId ?? ""} options={taxOpts} /></Field>
            <Field label="Sales account" htmlFor="incomeAccountId"><Select name="incomeAccountId" defaultValue={item?.incomeAccountId ?? sales?.id ?? ""} options={income} /></Field>
            <Field label="Purchase account" htmlFor="expenseAccountId" hint="Services only. Stock items are always bought into Inventory.">
              <Select name="expenseAccountId" defaultValue={item?.kind === "service" ? item.expenseAccountId ?? "" : ""} options={expense} />
            </Field>
            <Field label="Reorder point" htmlFor="reorderPoint" hint="Get an alert when stock falls to this level. Leave empty for no alert.">
              <Input name="reorderPoint" inputMode="decimal" defaultValue={item?.reorderPoint ?? ""} />
            </Field>
          </FormGrid>
          <Field label="Description" htmlFor="description" hint="Shown on invoices and orders."><Textarea name="description" rows={2} defaultValue={item?.description} /></Field>
          {item ? null : (
            <fieldset className="flex flex-col gap-3 rounded-[16px] bg-subtle p-4 @sm/main:p-5">
              <legend className="float-left w-full text-sm font-semibold text-fg">Stock you already have</legend>
              <Hint>Stock items only. Leave empty to start at zero; you can add stock later.</Hint>
              <FormGrid>
                <Field label="Opening quantity" htmlFor="openingQty"><Input name="openingQty" inputMode="decimal" placeholder="0" /></Field>
                <Field label="Cost per unit" htmlFor="openingCost" hint="Defaults to the purchase price."><Input name="openingCost" inputMode="decimal" placeholder="0.00" /></Field>
                <Field label="Opening location" htmlFor="openingLocationId"><Select name="openingLocationId" options={locations.map((l) => ({ value: l.id, label: l.name }))} /></Field>
                <Field label="As of" htmlFor="openingDate"><Input name="openingDate" type="date" defaultValue={data.day} /></Field>
              </FormGrid>
            </fieldset>
          )}
        </OpForm>
      </Section>
    </Screen>
  );
}

/* ───────── item detail ───────── */

async function itemPage({ ctx }: PageArgs, itemId: string) {
  ctx.requirePermission(PERM.inventoryView);
  const { d, books, locations } = await tx(ctx, async (sql) => ({
    d: await itemDetail(sql, ctx, itemId),
    books: await getBooks(sql, ctx),
    locations: await listLocations(sql, ctx),
  }));
  const { item } = d;
  const cur = books.baseCurrency;
  const canManage = ctx.can(PERM.inventoryManage);
  const canBuy = ctx.can(PERM.purchaseManage);
  const stock = item.kind === "stock";
  const locOpts = locations.map((l) => ({ value: l.id, label: l.name }));
  const unitLabel = (n: number) => `${qty(n)} ${item.unit}${n === 1 ? "" : "s"}`;
  return (
    <Screen
      title={item.name}
      description={`${item.sku} · ${stock ? "Stock item" : "Service"}${item.archived ? " · Archived" : ""}`}
      breadcrumbs={crumbs(ctx, { label: item.name })}
      actions={
        <>
          {canManage ? <Button href={ctx.href("inventory", "items", item.id, "edit")} variant="secondary" icon="pencil">Edit</Button> : null}
          {canManage ? (
            item.archived ? (
              <OpButton ws={ws(ctx)} op="item.archive" fields={{ id: item.id, restore: "true" }} label="Restore" />
            ) : (
              <OpButton ws={ws(ctx)} op="item.archive" fields={{ id: item.id }} label="Archive" confirm="Archived items are hidden from lists and pickers. Stock and history are kept." />
            )
          ) : null}
          {d.low && canBuy ? <Button href={`${ctx.href("inventory", "purchase-orders", "new")}?item=${item.id}`} icon="shopping-cart">Reorder</Button> : null}
        </>
      }
    >
      {stock ? (
        <StatGrid>
          <Stat label="On hand" value={unitLabel(d.onHand)} tone={d.low ? "warning" : undefined} hint={d.low ? "Low stock" : item.reorderPoint !== null ? `Reorder at ${qty(item.reorderPoint)}` : undefined} />
          <Stat label="Average cost" value={money(d.averageCost, cur)} hint="Per unit" />
          <Stat label="Stock value" value={money(item.stockValue, cur)} />
          <Stat label="Sale price" value={money(item.salePrice, cur)} />
        </StatGrid>
      ) : (
        <StatGrid>
          <Stat label="Sale price" value={money(item.salePrice, cur)} />
          <Stat label="Purchase price" value={money(item.purchasePrice, cur)} />
        </StatGrid>
      )}
      {stock ? (
        <Section title="Stock by location">
          <ListTable
            columns={[{ header: "Location" }, { header: "On hand", align: "right" }]}
            rows={d.levels.map((l) => ({ key: l.locationId, cells: [l.locationName, unitLabel(l.onHand)] }))}
          />
        </Section>
      ) : null}
      {stock && canManage && !item.archived ? (
        <div className="grid grid-cols-1 gap-4 @lg/main:grid-cols-3">
          <Section title="Count stock" description="Set what you actually have. Differences are recorded as an adjustment.">
            <OpForm ws={ws(ctx)} op="stock.count" fields={{ itemId: item.id }} submitLabel="Save count" submitVariant="secondary" resetOnSuccess>
              <Field label="Count at" htmlFor="count-location"><Select id="count-location" name="locationId" options={locOpts} /></Field>
              <Field label="Counted quantity" htmlFor="count-qty"><Input id="count-qty" name="counted" inputMode="decimal" required /></Field>
            </OpForm>
          </Section>
          {locations.length > 1 ? (
            <Section title="Move stock" description="Between your locations. The value doesn't change.">
              <OpForm ws={ws(ctx)} op="stock.transfer" fields={{ itemId: item.id }} submitLabel="Move" submitVariant="secondary" resetOnSuccess>
                <Field label="Move from" htmlFor="move-from"><Select id="move-from" name="fromLocationId" options={locOpts} /></Field>
                <Field label="Move to" htmlFor="move-to"><Select id="move-to" name="toLocationId" defaultValue={locOpts[1]?.value} options={locOpts} /></Field>
                <Field label="Quantity to move" htmlFor="move-qty"><Input id="move-qty" name="quantity" inputMode="decimal" required /></Field>
              </OpForm>
            </Section>
          ) : (
            <Section title="Move stock" description="Add a second location to move stock between them.">
              <Button href={ctx.href("inventory", "locations")} variant="secondary" icon="warehouse">Add a location</Button>
            </Section>
          )}
          <Section title="Add opening stock" description="Stock you had before you started. Not for deliveries: receive those on a purchase order.">
            <OpForm ws={ws(ctx)} op="stock.opening" fields={{ itemId: item.id }} submitLabel="Add stock" submitVariant="secondary" resetOnSuccess>
              <Field label="Add at" htmlFor="open-location"><Select id="open-location" name="locationId" options={locOpts} /></Field>
              <Field label="Quantity to add" htmlFor="open-qty"><Input id="open-qty" name="quantity" inputMode="decimal" required /></Field>
              <Field label="Cost per unit" htmlFor="open-cost"><Input id="open-cost" name="unitCost" inputMode="decimal" defaultValue={majorString(item.purchasePrice, cur)} /></Field>
            </OpForm>
          </Section>
        </div>
      ) : null}
      <Section title="Details">
        <DetailList
          items={[
            { label: "SKU", value: item.sku },
            { label: "Unit", value: item.unit },
            { label: "Sale price", value: money(item.salePrice, cur) },
            { label: "Purchase price", value: money(item.purchasePrice, cur) },
            ...(stock ? [{ label: "Reorder point", value: item.reorderPoint === null ? "No alert" : qty(item.reorderPoint) }] : []),
            ...(d.lastSupplier ? [{ label: "Last bought from", value: d.lastSupplier.name }] : []),
            ...(item.description ? [{ label: "Description", value: item.description }] : []),
          ]}
        />
      </Section>
      {stock ? (
        <Section title="History">
          <ListTable
            columns={[{ header: "What" }, { header: "Date" }, { header: "Location", hideOnMobile: true }, { header: "Quantity", align: "right" }, { header: "Value", align: "right" }]}
            rows={d.movements.map((m) => ({
              key: m.id,
              cells: [
                m.poId && canBuy ? (
                  <a key="w" href={ctx.href("inventory", "purchase-orders", m.poId)} className="font-medium text-fg hover:text-accent">
                    {MOVEMENT_LABEL[m.reason] ?? m.reason}
                    {m.sourceLabel ? ` · ${m.sourceLabel}` : ""}
                  </a>
                ) : (
                  `${MOVEMENT_LABEL[m.reason] ?? m.reason}${m.sourceLabel ? ` · ${m.sourceLabel}` : ""}`
                ),
                dateLabel(m.day),
                m.locationName,
                `${m.qty > 0 ? "+" : ""}${qty(m.qty)}`,
                m.value ? money(m.value, cur, { sign: true }) : "—",
              ],
            }))}
            empty={<EmptyState icon="clock" title="No stock movements yet" description="Opening stock, deliveries, sales and counts show here." />}
          />
        </Section>
      ) : null}
    </Screen>
  );
}

/* ───────── locations ───────── */

async function locationsPage({ ctx }: PageArgs) {
  ctx.requirePermission(PERM.inventoryView);
  const locations = await tx(ctx, (sql) => listLocations(sql, ctx));
  const canManage = ctx.can(PERM.inventoryManage);
  return (
    <Screen title="Locations" description="Where you keep stock: a shop, a back room, a warehouse." width="narrow" breadcrumbs={crumbs(ctx, { label: "Locations" })}>
      <ListTable
        columns={[{ header: "Location" }, { header: "Units on hand", align: "right" }]}
        rows={locations.map((l) => ({
          key: l.id,
          cells: [
            <span key="n" className="inline-flex flex-wrap items-center gap-2">
              {l.name}
              {l.isDefault ? <Badge tone="accent">Default</Badge> : null}
            </span>,
            qty(l.onHandUnits),
          ],
        }))}
      />
      {canManage ? (
        <>
          <Section title="Add a location">
            <OpForm ws={ws(ctx)} op="location.save" submitLabel="Add location" resetOnSuccess>
              <Field label="Location name" htmlFor="loc-name"><Input id="loc-name" name="name" required maxLength={100} placeholder="Back room" /></Field>
              <Checkbox name="isDefault" label="Make this the default location" className="min-h-10" />
            </OpForm>
          </Section>
          {locations.map((l) => (
            <Section key={l.id} title={l.name}>
              <OpForm ws={ws(ctx)} op="location.save" fields={{ id: l.id }} submitLabel="Save" submitVariant="secondary"
                secondary={l.isDefault ? null : <OpButton ws={ws(ctx)} op="location.archive" fields={{ id: l.id }} label="Archive" variant="ghost" confirm={`Archive ${l.name}? It must have no stock.`} />}>
                <Field label={`Name of ${l.name}`} htmlFor={`loc-${l.id}`}><Input id={`loc-${l.id}`} name="name" required maxLength={100} defaultValue={l.name} /></Field>
                {l.isDefault ? <Hint>This is the default location for new stock and deliveries.</Hint> : (
                  <Checkbox name="isDefault" label="Make this the default location" className="min-h-10" />
                )}
              </OpForm>
            </Section>
          ))}
        </>
      ) : null}
    </Screen>
  );
}

/* ───────── purchase orders ───────── */

const PO_TABS = [
  { value: "", label: "All" },
  { value: "draft", label: "Draft" },
  { value: "sent", label: "Sent" },
  { value: "partially_received", label: "Partly received" },
  { value: "received", label: "Received" },
  { value: "closed", label: "Closed" },
  { value: "cancelled", label: "Cancelled" },
];

async function poListPage({ ctx, searchParams }: PageArgs) {
  ctx.requirePermission(PERM.purchaseManage);
  const raw = sp(searchParams, "status") ?? "";
  const status = PO_TABS.some((t) => t.value === raw) ? raw : "";
  const q = sp(searchParams, "q") ?? "";
  const { pos, counts } = await tx(ctx, async (sql) => ({ pos: await listPos(sql, ctx, { status: status || null, q }), counts: await poCounts(sql, ctx) }));
  const base = ctx.href("inventory", "purchase-orders");
  return (
    <Screen
      title="Purchase orders"
      description="Order stock from suppliers, receive it, then turn it into a bill."
      breadcrumbs={crumbs(ctx, { label: "Purchase orders" })}
      actions={<Button href={ctx.href("inventory", "purchase-orders", "new")} icon="plus">New order</Button>}
      tabs={statusTabs(base, status, PO_TABS.map((t) => ({ ...t, count: t.value ? counts[t.value] : undefined })))}
    >
      <SearchBar action={base} q={q} keep={{ status: status || undefined }} placeholder="Search by number or supplier" label="Search orders" />
      <ListTable
        columns={[{ header: "Order" }, { header: "Supplier" }, { header: "Status" }, { header: "Expected", hideOnMobile: true }, { header: "Total", align: "right" }]}
        rows={pos.map((p) => ({
          key: p.id,
          href: ctx.href("inventory", "purchase-orders", p.id),
          cells: [p.number ?? "Draft", p.partyName ?? null, <StatusBadge key="s" status={p.status} />, p.expectedDate ? <span key="e">{onPhone("Expected")}{dateLabel(p.expectedDate)}</span> : null, money(p.total, p.currency)],
        }))}
        empty={
          q || status ? (
            <EmptyState icon="search" title="No orders match" />
          ) : (
            <EmptyState icon="truck" title="Create your first purchase order" description="Order stock from a supplier and track what has arrived." action={<Button href={ctx.href("inventory", "purchase-orders", "new")} icon="plus">New order</Button>} />
          )
        }
      />
    </Screen>
  );
}

async function poFormPage({ ctx, searchParams }: PageArgs, poId: string | null) {
  ctx.requirePermission(PERM.purchaseManage);
  const data = await tx(ctx, async (sql) => {
    const po = poId ? await getPo(sql, ctx, poId) : null;
    if (poId && !po) throw new NotFoundError("Purchase order");
    const lines = po ? await poLines(sql, ctx, po.id) : [];
    const rates = await taxRatesById(sql, ctx);
    let initial: EditorLine[] = lines.map((l) => ({ itemId: l.itemId, description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, taxRateId: l.taxRateId }));
    let partyId = po?.partyId ?? "";
    // Reorder shortcut: ?item=<id> or ?reorder=1 (all low items) pre-fills lines + their last supplier
    const one = sp(searchParams, "item");
    if (!po && (sp(searchParams, "reorder") || (one && isUuid(one)))) {
      const low = (await listItems(sql, ctx, { tab: one ? "" : "low" })).filter((i) => (one ? i.id === one && i.kind === "stock" : true));
      const last = await lastSuppliers(sql, ctx, low.map((i) => i.id));
      partyId = pickSupplier(low.map((i) => last.get(i.id)?.id)) ?? "";
      const chosen = partyId ? low.filter((i) => !last.get(i.id) || last.get(i.id)!.id === partyId) : low;
      initial = chosen.map((i) => ({ itemId: i.id, description: i.description || i.name, quantity: reorderQty(i.onHand, i.reorderPoint), unitPrice: i.purchasePrice, taxRateId: i.purchaseTaxRateId }));
    }
    return {
      po,
      initial,
      partyId,
      inclusive: po ? poTotals(po, lines, rates).inclusive : false,
      books: await getBooks(sql, ctx),
      editor: await editorData(sql, ctx, "purchase"),
      suppliers: await partyOptions(sql, ctx, "supplier"),
      locations: await listLocations(sql, ctx),
      day: await today(ctx),
    };
  });
  const { po, books, editor, suppliers, locations } = data;
  if (po && po.status !== "draft") {
    return (
      <Screen title={`Order ${po.number ?? ""}`} width="narrow" breadcrumbs={crumbs(ctx, { label: "Purchase orders", href: ctx.href("inventory", "purchase-orders") })}>
        <EmptyState icon="lock" title="This order was already sent" description="Sent orders can't be edited. Cancel it and create a new one if something changed." action={<Button href={ctx.href("inventory", "purchase-orders", po.id)} variant="secondary">Back to the order</Button>} />
      </Screen>
    );
  }
  const currency = po?.currency ?? books.baseCurrency;
  return (
    <Screen
      title={po ? "Edit draft order" : "New purchase order"}
      breadcrumbs={crumbs(ctx, { label: "Purchase orders", href: ctx.href("inventory", "purchase-orders") }, { label: po ? "Edit" : "New" })}
    >
      <OpForm ws={ws(ctx)} op="purchase_order.save" submitLabel="Save draft" fields={{ id: po?.id }}
        className={"flex flex-col gap-4 [&>div:last-child]:sticky [&>div:last-child]:bottom-0 [&>div:last-child]:z-10 [&>div:last-child]:justify-end [&>div:last-child]:bg-bg/90 [&>div:last-child]:py-3 [&>div:last-child]:backdrop-blur"}>
        <Section title="Supplier and delivery">
          <FormGrid>
            <Field label="Supplier" htmlFor="partyId"><Select name="partyId" defaultValue={data.partyId} options={[{ value: "", label: suppliers.length ? "Choose a supplier…" : "No suppliers yet: add one below" }, ...suppliers]} /></Field>
            <Field label="Deliver to" htmlFor="locationId"><Select name="locationId" defaultValue={po?.locationId ?? locations[0]?.id} options={locations.map((l) => ({ value: l.id, label: l.name }))} /></Field>
            <Field label="New supplier name" htmlFor="supplierName" hint="Only if the supplier isn't in the list."><Input name="supplierName" maxLength={200} /></Field>
            <Field label="New supplier email" htmlFor="supplierEmail" hint="Where to email the order."><Input name="supplierEmail" type="email" maxLength={320} /></Field>
            <Field label="Order date" htmlFor="orderDate"><Input name="orderDate" type="date" defaultValue={po?.orderDate ?? data.day} /></Field>
            <Field label="Expected by" htmlFor="expectedDate"><Input name="expectedDate" type="date" defaultValue={po?.expectedDate ?? ""} /></Field>
            <Field label="Currency" htmlFor="currency" hint={`Your books are in ${books.baseCurrency}.`}><Input name="currency" maxLength={3} defaultValue={currency} /></Field>
          </FormGrid>
        </Section>
        <Section title="What you're ordering">
          <LineEditor initial={data.initial} items={editor.items} taxRates={editor.taxRates} accounts={[]} currency={currency} pricesIncludeTax={data.inclusive} showAccount={false} />
        </Section>
        <Section title="Note to supplier">
          <Field label="Notes" htmlFor="notes"><Textarea name="notes" rows={2} defaultValue={po?.notes} placeholder="Delivery instructions, references…" /></Field>
        </Section>
      </OpForm>
    </Screen>
  );
}

async function poPage({ ctx }: PageArgs, poId: string) {
  ctx.requirePermission(PERM.purchaseManage);
  const data = await tx(ctx, async (sql) => {
    const po = await getPo(sql, ctx, poId);
    if (!po) throw new NotFoundError("Purchase order");
    const lines = await poLines(sql, ctx, poId);
    const rates = await taxRatesById(sql, ctx);
    return { po, lines, totals: poTotals(po, lines, rates), bills: await billsForPo(sql, ctx, poId), locations: await listLocations(sql, ctx), day: await today(ctx), rates };
  });
  const { po, lines, totals, bills, locations } = data;
  const cur = po.currency;
  const s = po.status;
  const receivable = s === "sent" || s === "partially_received";
  const unbilled = lines.some((l) => unbilledQty(l.quantityReceived, l.quantityBilled) > 0);
  const canBill = (s === "partially_received" || s === "received" || s === "closed") && unbilled;
  const pdfHref = `/api/w/${ws(ctx)}/erp/inventory/po-pdf/${po.id}`;
  const deliverTo = locations.find((l) => l.id === po.locationId)?.name ?? null;
  const actions: ReactNode[] = [];
  let primary: ReactNode = null; // leads the header row on phone (N-E1), last on wide
  if (s === "draft") {
    actions.push(<Button key="edit" href={ctx.href("inventory", "purchase-orders", po.id, "edit")} variant="secondary" icon="pencil">Edit</Button>);
    actions.push(<OpButton key="cancel" ws={ws(ctx)} op="purchase_order.cancel" fields={{ id: po.id }} label="Cancel order" variant="ghost" confirm="Cancel this draft order?" />);
    const mark = <OpButton key="mark" ws={ws(ctx)} op="purchase_order.send" fields={{ id: po.id, mode: "mark" }} label="Mark as sent" variant={po.partyEmail ? "secondary" : "primary"} />;
    if (po.partyEmail) actions.push(mark);
    else primary = mark;
    if (po.partyEmail)
      primary = (<OpButton key="email" ws={ws(ctx)} op="purchase_order.send" fields={{ id: po.id, mode: "email" }} label="Email to supplier" variant="primary" icon="send" confirm={`Email this order to ${po.partyEmail}?`} confirmLabel="Send" />);
  } else {
    if (s === "sent") actions.push(<OpButton key="cancel" ws={ws(ctx)} op="purchase_order.cancel" fields={{ id: po.id }} label="Cancel order" variant="ghost" confirm="Cancel this order? Nothing has been received on it." />);
    if (po.partyEmail && receivable) actions.push(<OpButton key="email" ws={ws(ctx)} op="purchase_order.send" fields={{ id: po.id, mode: "email" }} label="Email again" confirm={`Email this order to ${po.partyEmail} again?`} confirmLabel="Send" />);
    if (s === "partially_received" || s === "received") actions.push(<OpButton key="close" ws={ws(ctx)} op="purchase_order.close" fields={{ id: po.id }} label="Close order" variant="secondary" confirm="Close this order? Nothing more will be received on it." />);
    if (canBill) primary = <OpButton key="bill" ws={ws(ctx)} op="purchase_order.create_bill" fields={{ id: po.id }} label="Create bill" variant="primary" icon="receipt" />;
  }
  return (
    <Screen
      title={po.number ? `Purchase order ${po.number}` : "Draft purchase order"}
      description={po.partyName ?? "No supplier yet"}
      breadcrumbs={crumbs(ctx, { label: "Purchase orders", href: ctx.href("inventory", "purchase-orders") }, { label: po.number ?? "Draft" })}
      // N-E1: the primary leads the row on phone. X-E1: Download PDF is a link, so it folds into More on phone (row never wraps).
      actions={<HeaderActions primary={primary} secondaries={actions} more={[{ label: "Download PDF", href: pdfHref, icon: "download", external: true }]} />}
    >
      {(s === "received" || s === "partially_received") && bills.length && !unbilled ? (
        <Hint>Everything received is on a bill. Close the order once its bills are posted; any price or exchange difference is settled then.</Hint>
      ) : null}
      {s === "draft" && !po.partyEmail && po.partyId ? <Hint>This supplier has no email address. Add one to the supplier to email orders, or mark the order as sent.</Hint> : null}
      <Section>
        <DetailList
          items={[
            { label: "Status", value: <StatusBadge status={s} /> },
            { label: "Supplier", value: po.partyName ?? "—" },
            { label: "Order date", value: dateLabel(po.orderDate) },
            { label: "Expected by", value: dateLabel(po.expectedDate) },
            { label: "Deliver to", value: deliverTo ?? "—" },
            { label: "Total", value: money(totals.total, cur) },
            ...(po.sentAt ? [{ label: "Sent", value: dateLabel(po.sentAt) }] : []),
            ...(po.notes ? [{ label: "Notes", value: po.notes }] : []),
          ]}
        />
      </Section>
      {receivable ? (
        <Section title="Receive delivery" description="Enter what arrived. Partial deliveries are fine; stock goes up straight away.">
          <OpForm ws={ws(ctx)} op="purchase_order.receive" fields={{ id: po.id }} submitLabel="Receive">
            <ul className="flex flex-col divide-y divide-border">
              {lines.map((l) => {
                const left = remainingQty(l.quantity, l.quantityReceived);
                return (
                  <li key={l.id} className="flex min-h-14 flex-wrap items-center justify-between gap-3 py-3">
                    <div className="min-w-0 flex-1 basis-48">
                      <div className="break-words text-sm font-medium text-fg">{l.description}</div>
                      <div className="text-xs text-muted">{qty(l.quantityReceived)} of {qty(l.quantity)} received</div>
                    </div>
                    <input
                      name={`qty_${l.id}`}
                      aria-label={`Quantity received for ${l.description}`}
                      inputMode="decimal"
                      defaultValue={left > 0 ? qty(left) : "0"}
                      disabled={left <= 0}
                      className="h-10 w-28 rounded-md border border-control bg-surface px-3 text-right text-sm tabular-nums text-fg focus-visible:border-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60 max-lg:h-11"
                    />
                  </li>
                );
              })}
            </ul>
            <FormGrid>
              <Field label="Received into" htmlFor="recv-location"><Select id="recv-location" name="locationId" defaultValue={po.locationId ?? undefined} options={locations.map((l) => ({ value: l.id, label: l.name }))} /></Field>
              <Field label="Date received" htmlFor="recv-date"><Input id="recv-date" name="date" type="date" defaultValue={data.day} /></Field>
            </FormGrid>
          </OpForm>
        </Section>
      ) : null}
      <Section title="Lines">
        <ListTable
          columns={[{ header: "Item" }, { header: "Ordered", align: "right", card: "label" }, { header: "Received", align: "right", card: "label" }, { header: "Billed", align: "right", hideOnMobile: true, card: "label" }, { header: "Price", align: "right", hideOnMobile: true, card: "label" }, { header: "Amount", align: "right" }]}
          rows={lines.map((l, k) => ({
            key: l.id,
            cells: [
              l.itemId ? (
                <a key="i" href={ctx.href("inventory", "items", l.itemId)} className="font-medium text-fg hover:text-accent">{l.description}</a>
              ) : (
                l.description
              ),
              qty(l.quantity),
              qty(l.quantityReceived),
              qty(l.quantityBilled),
              money(l.unitPrice, cur),
              money((totals.inclusive ? totals.lines[k]?.gross : totals.lines[k]?.net) ?? 0, cur),
            ],
          }))}
          footer={["Total", "", "", "", "", money(totals.total, cur)]}
        />
        {totals.taxTotal ? <Hint>Includes {money(totals.taxTotal, cur)} tax.</Hint> : null}
      </Section>
      {bills.length ? (
        <Section title="Bills">
          <ListTable
            columns={[{ header: "Bill" }, { header: "Date" }, { header: "Status" }, { header: "Total", align: "right" }]}
            rows={bills.map((b) => ({ key: b.id, href: ctx.href("expenses", b.id), cells: [b.number ?? "Draft bill", dateLabel(b.day), <StatusBadge key="s" status={b.status} />, money(b.total, b.currency)] }))}
          />
        </Section>
      ) : null}
    </Screen>
  );
}

/* ───────── router ───────── */

export async function inventoryRouter(args: PageArgs) {
  const [a, b, c] = args.rest;
  if (!a) return itemsPage(args);
  if (a === "locations" && !b) return locationsPage(args);
  if (a === "items") {
    if (b === "new" && !c) return itemFormPage(args, null);
    if (b && isUuid(b)) return c === "edit" ? itemFormPage(args, b) : itemPage(args, b);
  }
  if (a === "purchase-orders") {
    if (!b) return poListPage(args);
    if (b === "new" && !c) return poFormPage(args, null);
    if (isUuid(b)) return c === "edit" ? poFormPage(args, b) : poPage(args, b);
  }
  throw new NotFoundError("Page");
}
