"""Simulate a Li.Fi swap on Base (eth_simulateV1, no funds, nothing broadcast) and print where the output lands.

A: a quote built for the old webapp placeholder address, executed from a wallet -> output goes to the placeholder.
B: a quote built for the wallet itself -> output goes to the wallet.
Run: python3 scripts/audit/simulate_swap_recipient.py (writes quotes.json to the current directory).
"""
import json,urllib.request,sys
W='0x6e3F6629411720cA24Ef268e5a051bB29c0210eC'; P='0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045'
USDC='0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'; AMT=str(5*10**14)
TRANSFER='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
def get(u):
    r=urllib.request.Request(u,headers={'accept':'application/json','user-agent':'sim/1'}); return json.load(urllib.request.urlopen(r,timeout=40))
def rpc(url,method,params):
    r=urllib.request.Request(url,data=json.dumps({'jsonrpc':'2.0','id':1,'method':method,'params':params}).encode(),headers={'content-type':'application/json','user-agent':'sim/1'})
    return json.load(urllib.request.urlopen(r,timeout=40))
def quote(addr):
    q=get(f'https://li.quest/v1/quote?fromChain=8453&toChain=8453&fromToken=0x0000000000000000000000000000000000000000&toToken={USDC}&fromAmount={AMT}&fromAddress={addr}&toAddress={addr}&slippage=0.03')
    return q
RPCS=['https://mainnet.base.org','https://base-rpc.publicnode.com','https://base.drpc.org']
def simulate(tx,label):
    call={'from':W,'to':tx['to'],'data':tx['data'],'value':tx['value'],'gas':hex(2_000_000)}
    for url in RPCS:
        try:
            res=rpc(url,'eth_simulateV1',[{'blockStateCalls':[{'stateOverrides':{W:{'balance':hex(10**18)}},'calls':[call]}],'traceTransfers':False,'validation':False},'latest'])
        except Exception as e:
            print(label,url,'ERR',str(e)[:80]); continue
        if 'error' in res: print(label,url,'rpc error',str(res['error'])[:120]); continue
        c=res['result'][0]['calls'][0]
        if c.get('status')!='0x1':
            print(label,url,'simulation did not succeed, status',c.get('status'),str(c.get('error'))[:120]); continue
        outs=[('0x'+l['topics'][2][-40:], int(l['data'],16)) for l in c.get('logs',[]) if l['address'].lower()==USDC and l['topics'][0]==TRANSFER]
        print(f"{label}: node={url.split('//')[1]} block={int(res['result'][0]['number'],16)} status={c.get('status')} gasUsed={int(c.get('gasUsed','0x0'),16)}")
        for to,amt in outs: print(f"   USDC transfer -> {to}  {amt/1e6:.6f}")
        fin=[o for o in outs if o[0].lower() in (W.lower(),P.lower())]
        print('   FINAL RECIPIENT:', [('agent wallet' if t.lower()==W.lower() else 'PLACEHOLDER (vitalik.eth)',a/1e6) for t,a in fin] or 'none of the two')
        return fin[-1][0].lower() if fin else None
    return None
def main():
    qa=quote(P); qb=quote(W)
    json.dump({'placeholder':qa,'wallet':qb},open('quotes.json','w'))
    for name,q in (('placeholder-built',qa),('wallet-built',qb)):
        print(name,'tool',q.get('tool'),'action.toAddress',q['action'].get('toAddress'),'to',q['transactionRequest']['to'])
    a=simulate(qa['transactionRequest'],'A. OLD Mini App behaviour: placeholder-built tx signed by the wallet')
    b=simulate(qb['transactionRequest'],'B. NEW behaviour: tx rebuilt for the signing wallet')
    # Evidence only counts if both simulations succeeded with the expected recipient.
    if a!=P.lower() or b!=W.lower():
        print('NO VALID EVIDENCE: expected A -> placeholder and B -> wallet; got',a,b); sys.exit(1)

if __name__=='__main__':
    main()
