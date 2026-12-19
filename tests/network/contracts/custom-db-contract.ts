import { Standard } from "@activeledger/activecontracts";
import { HTTP } from "@activeledger/activetoolkits";

/**
 * Writes one document to a custom database on the node's storage with the
 * HTTP toolkit, the way a contract keeping its own records does, then reads
 * it back. The output payload names the storage (`url`), the database, the
 * document and how the body is sent:
 *
 *  - object:      the toolkit is given an object
 *  - json-string: the toolkit is given the document already as a JSON string
 *  - text-plain:  a JSON string sent with Content-Type text/plain
 *
 * Votes no if the write or the read back fails, so the transaction says
 * whether the storage took it.
 */
export default class CustomDb extends Standard {
  public verify(selfsigned: boolean): Promise<boolean> {
    return selfsigned ? Promise.reject("No self sign") : Promise.resolve(true);
  }

  public async vote(): Promise<boolean> {
    const given: any = this.transactions.$o[Object.keys(this.transactions.$o)[0]];
    const base = `${given.url}/${given.db}`;
    const doc = { _id: String(given.id), value: given.value, mode: given.mode };
    let written: any;
    if (given.mode === "object") {
      written = await HTTP.send(base, "POST", undefined, doc);
    } else if (given.mode === "json-string") {
      written = await HTTP.send(base, "POST", undefined, JSON.stringify(doc));
    } else if (given.mode === "text-plain") {
      written = await HTTP.send(base, "POST", ["Content-Type:text/plain"], JSON.stringify(doc));
    } else {
      throw "Unknown mode";
    }
    if (!written || written.data === undefined || written.data === null) throw "The write had no answer";
    const read: any = await HTTP.send(`${base}/${encodeURIComponent(doc._id)}`, "GET");
    const back = typeof read?.data === "string" ? JSON.parse(read.data) : read?.data;
    if (!back || back.value !== doc.value) throw `Read back ${JSON.stringify(back)}`;
    return true;
  }

  public commit(): Promise<any> {
    return Promise.resolve(true);
  }
}
