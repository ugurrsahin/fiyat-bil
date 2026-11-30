/* =========================================================
   Bağlantı katmanı: PeerJS yerine Firebase Realtime Database.
   Oyunun geri kalanı PeerJS ile konuşuyormuş gibi çalışır (aynı
   Peer / connection arayüzü), ama bütün mesajlar normal web
   trafiğiyle (HTTPS, 443) Firebase üzerinden gider. Şirket ağları
   doğrudan tarayıcıdan tarayıcıya bağlantıyı engellese de çalışır.
   Veri yapısı (yalnızca rooms/<KOD> altında):
     host            : oda sahibi bağlıyken var
     online/<id>     : odadaki oyuncular (bağlantı kopunca silinir)
     inbox/<push>    : oyunculardan oda sahibine mesajlar
     to/<id>/<push>  : oda sahibinden oyuncuya mesajlar
   ========================================================= */
const FIREBASE_URL = "https://fiyat-bil-default-rtdb.europe-west1.firebasedatabase.app";
(function(){
  if(typeof firebase === "undefined" || !firebase.database) return;   // SDK yüklenemediyse Peer tanımlanmaz, oyun uyarı verir
  const PREFIX_FB = "fiyatbil-oyun-v1-";
  const ODA_KAPANMA_MS = 20000;   // oda sahibinin bağlantısı bu kadar süre gelmezse oda kapandı sayılır
  let db = null;
  function veritabani(){
    if(!db){ (firebase.apps.length ? firebase.app() : firebase.initializeApp({ databaseURL: FIREBASE_URL })); db = firebase.database(); }
    return db;
  }
  const yeniId = () => { const a = "abcdefghijkmnpqrstuvwxyz23456789"; let s = ""; for(let i=0;i<12;i++) s += a[Math.floor(Math.random()*a.length)]; return s; };
  const kodu = id => String(id||"").replace(PREFIX_FB, "").toUpperCase();
  const paket = m => ({ j: JSON.stringify(m) });
  const ac = v => { try{ return JSON.parse(v.j); }catch(e){ return null; } };

  class Olaylar {
    constructor(){ this._o = {}; }
    on(ad, f){ (this._o[ad] ||= []).push(f); return this; }
    _yay(ad, ...a){ for(const f of (this._o[ad]||[]).slice()) { try{ f(...a); }catch(e){ console.error(e); } } }
  }

  /* oda sahibi tarafında bir oyuncuyla bağlantı */
  class HostBaglanti extends Olaylar {
    constructor(peer, oyuncuId){ super(); this.peer = oyuncuId; this._p = peer; this.open = true; }
    send(m){ if(!this.open) return; this._p._oda.child("to").child(this.peer).push(paket(m)); }
    close(){ if(!this.open) return; this.open = false; this._p._baglantilar.delete(this.peer); }
    _kapandi(){ if(!this.open) return; this.open = false; this._p._baglantilar.delete(this.peer); this._yay("close"); }
  }

  /* oyuncu tarafında oda sahibiyle bağlantı */
  class OyuncuBaglanti extends Olaylar {
    constructor(peer, kod){ super(); this.peer = PREFIX_FB + kod; this._p = peer; this._kod = kod; this.open = false; this._bitti = false; }
    send(m){ if(this.open) this._p._oda.child("inbox").push(Object.assign(paket(m), { from: this._p.id })); }
    close(){ this._bitir(false); }
    _bitir(olayla){
      if(this._bitti) return; this._bitti = true; this.open = false;
      clearTimeout(this._kapanma);
      this._p._temizle();
      if(olayla) this._yay("close");
    }
  }

  class FirebasePeer extends Olaylar {
    constructor(id){
      super();
      this.id = id ? String(id) : yeniId();
      this._host = !!id;
      this._baglantilar = new Map();
      this._dinleyiciler = [];
      this._yokEdildi = false;
      this._baglandiMi = false;
      setTimeout(() => this._basla(), 0);
    }
    _dinle(ref, olay, f){ ref.on(olay, f, h => this._hata(h)); this._dinleyiciler.push([ref, olay, f]); }
    _hata(h){ if(this._yokEdildi) return; console.error(h); this._yay("error", { type: (h && /permission/i.test(String(h.code||h.message))) ? "peer-unavailable" : "server-error", message: String(h && h.message || h) }); }
    _basla(){
      let d; try{ d = veritabani(); }catch(e){ return this._hata(e); }
      this._dinle(d.ref(".info/connected"), "value", s => {
        if(this._yokEdildi) return;
        const bagli = s.val() === true;
        if(bagli && !this._baglandiMi){ this._baglandiMi = true; this._host ? this._hostAc() : this._yay("open", this.id); }
        else if(bagli) this._yenidenBaglandi();
      });
    }
    /* ---------- oda sahibi ---------- */
    async _hostAc(){
      const kod = kodu(this.id);
      this._oda = veritabani().ref("rooms/" + kod);
      try{
        const var_ = await this._oda.child("host").get();
        if(var_.exists()){ this._yay("error", { type: "unavailable-id" }); return; }
        await this._oda.remove();                                   // aynı koddan kalmış eski veriyi temizle
        await this._hostIsaretle();
      }catch(e){ return this._hata(e); }
      this._dinle(this._oda.child("inbox"), "child_added", s => {
        const v = s.val(); s.ref.remove().catch(() => {});
        if(!v || !v.from) return;
        const m = ac(v); if(!m) return;
        let c = this._baglantilar.get(v.from);
        if(!c){ c = new HostBaglanti(this, v.from); this._baglantilar.set(v.from, c); this._yay("connection", c); }
        c._yay("data", m);
      });
      this._dinle(this._oda.child("online"), "child_removed", s => { const c = this._baglantilar.get(s.key); if(c) c._kapandi(); });
      this._yay("open", this.id);
    }
    async _hostIsaretle(){
      const h = this._oda.child("host");
      await h.onDisconnect().remove();
      await h.set({ at: firebase.database.ServerValue.TIMESTAMP });
    }
    /* ---------- oyuncu ---------- */
    connect(hedef){
      const kod = kodu(hedef);
      const c = new OyuncuBaglanti(this, kod);
      this._oda = veritabani().ref("rooms/" + kod);
      this._baglanti = c;
      (async () => {
        try{
          const h = await this._oda.child("host").get();
          if(!h.exists()){ this._yay("error", { type: "peer-unavailable" }); return; }
          await this._oyuncuIsaretle();
        }catch(e){ return this._hata(e); }
        this._dinle(this._oda.child("to").child(this.id), "child_added", s => {
          const v = s.val(); s.ref.remove().catch(() => {});
          const m = v && ac(v); if(m && !c._bitti) c._yay("data", m);
        });
        this._dinle(this._oda.child("host"), "value", s => {
          if(s.exists()){ clearTimeout(c._kapanma); c._kapanma = null; return; }
          if(!c._kapanma) c._kapanma = setTimeout(() => c._bitir(true), ODA_KAPANMA_MS);
        });
        c.open = true;
        c._yay("open");
      })();
      return c;
    }
    async _oyuncuIsaretle(){
      const o = this._oda.child("online").child(this.id), t = this._oda.child("to").child(this.id);
      await o.onDisconnect().remove();
      await t.onDisconnect().remove();
      await o.set(true);
    }
    /* bağlantı koptu ve geri geldi: varlığımızı yeniden bildir */
    async _yenidenBaglandi(){
      try{
        if(this._host && this._oda){ await this._hostIsaretle(); }
        else if(this._baglanti && this._baglanti.open){ await this._oyuncuIsaretle(); this._baglanti._yay("open"); }
      }catch(e){ console.error(e); }
    }
    _temizle(){
      for(const [ref, olay, f] of this._dinleyiciler) { try{ ref.off(olay, f); }catch(e){} }
      this._dinleyiciler = [];
      if(this._oda && !this._host){
        const o = this._oda.child("online").child(this.id), t = this._oda.child("to").child(this.id);
        const sus = x => { try{ x.catch(() => {}); }catch(e){} };   // izin/çevrimdışı hatalarını yut: temizlik zaten "en iyi çaba"
        sus(o.onDisconnect().cancel()); sus(t.onDisconnect().cancel()); sus(o.remove()); sus(t.remove());
      }
    }
    destroy(){
      if(this._yokEdildi) return;
      this._yokEdildi = true;
      if(this._baglanti) this._baglanti._bitir(false);
      this._temizle();
      if(this._host && this._oda){ const h = this._oda.child("host"); h.onDisconnect().cancel().catch(() => {}); h.remove().catch(() => {}); }
    }
    reconnect(){}
  }
  window.Peer = FirebasePeer;
})();
