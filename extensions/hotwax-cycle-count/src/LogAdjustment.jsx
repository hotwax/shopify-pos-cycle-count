import {useEffect, useRef, useState} from 'preact/hooks';
import {CatalogPicker} from './CatalogPicker.jsx';

export function LogAdjustment({request, back}) {
  const [product, setProduct] = useState(null);
  const [options, setOptions] = useState(null);
  const [direction, setDirection] = useState('add');
  const [units, setUnits] = useState('1');
  const [reason, setReason] = useState('');
  const [pickReason, setPickReason] = useState(false);
  const [status, setStatus] = useState('editing');
  const [error, setError] = useState('');
  const sending = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    request('adjustmentReasons', {}, {signal: controller.signal}).then(setOptions)
      .catch(e => {if (!controller.signal.aborted) setError(e.message);});
    return () => controller.abort();
  }, [request]);

  const quantity = Number(units);
  const ready = product && reason && /^\d+$/.test(units) && Number.isSafeInteger(quantity) && quantity > 0;
  const signed = direction === 'add' ? quantity : -quantity;
  const summary = (signed > 0 ? '+' : '') + signed + ' · ' + (product?.sku || product?.primary || product?.productId);
  async function save() {
    if (sending.current || !ready) return;
    sending.current = true;
    setStatus('saving');
    try {
      await request('logAdjustment', {productId: product.productId, quantity: signed, reasonEnumId: reason});
      setStatus('saved');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'OMS could not confirm the adjustment.');
      setStatus('failed');
    }
  }
  const locked = status !== 'editing';
  return <s-scroll-box><s-box padding="large"><s-stack direction="block" gap="base">
    {options?.facilityName && <s-text type="strong">{options.facilityName}</s-text>}
    {error && <s-banner tone="critical" heading={error}/>}
    {status === 'saved' ? <><s-banner tone="success" heading="Adjustment logged">{summary}</s-banner><s-button onClick={back}>Done</s-button></>
      : status === 'failed' ? <><s-text>Check the inventory history before submitting another adjustment.</s-text><s-button onClick={back}>Back to cycle count</s-button></>
      : !options ? !error && <s-spinner accessibilityLabel="Loading adjustment reasons"/>
      : !options.reasons.length ? <s-banner tone="warning" heading="No inventory adjustment reasons are configured in OMS."/>
      : !product ? <CatalogPicker request={request} onPick={setProduct}/>
      : pickReason ? <s-section heading="Adjustment reason"><s-stack direction="block" gap="small">
        {options.reasons.map(item => <s-button key={item.id} onClick={() => {setReason(item.id); setPickReason(false);}}>{item.label}</s-button>)}
      </s-stack></s-section>
      : <>
        <s-text type="strong">{product.title || product.primary}</s-text>
        <s-text>{product.sku || product.productId}</s-text>
        <s-button disabled={locked} onClick={() => setProduct(null)}>Change product</s-button>
        <s-choice-list values={[direction]} onChange={e => setDirection(e.currentTarget.values[0])}>
          <s-choice value="add" selected={direction === 'add'} disabled={locked}>Add stock</s-choice>
          <s-choice value="remove" selected={direction === 'remove'} disabled={locked}>Remove stock</s-choice>
        </s-choice-list>
        <s-number-field label="Units to adjust" min={1} inputMode="numeric" value={units} disabled={locked} onInput={e => setUnits(e.currentTarget.value)}/>
        <s-button disabled={locked} onClick={() => setPickReason(true)}>{options.reasons.find(item => item.id === reason)?.label || 'Choose adjustment reason'}</s-button>
        <s-button variant="primary" loading={locked} disabled={!ready || locked} onClick={save}>Log adjustment</s-button>
      </>}
  </s-stack></s-box></s-scroll-box>;
}
