/** Default-off indexed ideal-net backend. Stateful device scheduling is unchanged.
 * The reference constructor validates/settles the actual netlist once; runtime
 * resolution below uses driver/net indices, not an alternative machine topology.
 */
import {DigitalCircuit,CircuitFault} from './digital-circuit.js';
const decode=[0,1,'X','Z'];
const encode=v=>v===0?0:v===1?1:v==='X'?2:v==='Z'?3:-1;
const RESOLVE_PENDING = 1;
const PUBLISH_PENDING = 2;
const keyOf=(part,pin)=>`${part}.${String(pin).toLowerCase()}`;

export class CompiledDigitalCircuit {
    #roots; #rootIndices; #bindings=new Map(); #bound=new Map();
    #driverNames; #driverNets; #netDriverOffsets; #netDriverIds;
    #drivers; #defined; #publishedDrivers;
    #levels; #conflicts; #publishedLevels; #publishedConflicts;
    #dirty=[]; #evalDirty=new Set(); #snapshotDirty=[]; #driverDirty=[];
    #netPending; #driverPending;
    #evaluators; #netEvaluators; #scheduled; #watchers;
    #driveLayouts; #layouts=new Map();
    constructor(options = {}) {
        const compileEvaluators=options.compileEvaluators??false;
        if(typeof compileEvaluators!=='boolean')throw new TypeError('compileEvaluators');
        this.#driveLayouts=options.driveLayouts??false;
        if(typeof this.#driveLayouts!=='boolean')throw new TypeError('driveLayouts');
        const reference=new DigitalCircuit(options);
        this.parts=reference.parts;this.parent=reference.parent;this.outputs=reference.outputs;
        this.maxDeltas=reference.maxDeltas;
        this.#roots=[...reference.snapshot.keys()];
        this.#rootIndices=new Map(this.#roots.map((root,i)=>[root,i]));
        this.#driverNames=[...this.outputs];
        const driverIndices=new Map(this.#driverNames.map((name,i)=>[name,i]));
        this.#driverNets=new Uint32Array(this.#driverNames.length);
        const netDrivers=this.#roots.map(()=>[]);
        this.#drivers=new Uint8Array(this.#driverNames.length);this.#drivers.fill(3);
        this.#defined=new Uint8Array(this.#driverNames.length);
        this.#netPending=new Uint8Array(this.#roots.length);
        this.#driverPending=new Uint8Array(this.#driverNames.length);
        for(let d=0;d<this.#driverNames.length;d++) {
            const name=this.#driverNames[d],n=this.#rootIndices.get(this.parent.get(name));
            this.#driverNets[d]=n;netDrivers[n].push(d);
            if(reference.drives.has(name)){this.#defined[d]=1;this.#drivers[d]=encode(reference.drives.get(name));}
        }
        // Each net owns one contiguous range in canonical diagnostic order.
        this.#netDriverOffsets=new Uint32Array(netDrivers.length+1);
        this.#netDriverIds=new Uint32Array(this.#driverNames.length);
        for(let n=0;n<netDrivers.length;n++) {
            const drivers=netDrivers[n];
            drivers.sort((a,b)=>this.#driverNames[a].localeCompare(this.#driverNames[b]));
            const offset=this.#netDriverOffsets[n];
            this.#netDriverIds.set(drivers,offset);
            this.#netDriverOffsets[n+1]=offset+drivers.length;
        }
        this.#publishedDrivers=this.#drivers.slice();
        this.#levels=new Uint8Array(this.#roots.length);this.#conflicts=new Uint8Array(this.#roots.length);
        for(let n=0;n<this.#roots.length;n++) {
            const state=reference.snapshot.get(this.#roots[n]);this.#levels[n]=encode(state.value);this.#conflicts[n]=Number(state.conflict);
        }
        this.#publishedLevels=this.#levels.slice();this.#publishedConflicts=this.#conflicts.slice();
        for(const [id,part] of this.parts) {
            const bindings=new Map();
            for(const pin of part.pins) {
                const key=keyOf(id,pin);
                bindings.set(pin.toLowerCase(),{key,net:this.#rootIndices.get(this.parent.get(key)),driver:driverIndices.get(key)});
            }
            this.#bindings.set(id,bindings);
        }
        this.#evaluators=[...this.parts].filter(([,part])=>part.evaluate).map(([id,part])=>{
            const read=pin=>decode[this.#levels[this.#lookup(id,pin).net]];
            // A word evaluator drives binary levels in declared output order.
            const factory=compileEvaluators&&(part.compileEvaluateWord??part.compileEvaluate);
            const wordOutput=Boolean(compileEvaluators&&part.compileEvaluateWord);
            const outputDrivers=wordOutput?part.outputs.map(pin=>this.#lookup(id,pin).driver):null;
            if(outputDrivers&&(outputDrivers.length>32||new Set(outputDrivers).size!==outputDrivers.length))
                throw new RangeError('compiled output word requires up to 32 distinct pins');
            const evaluate=factory?factory.call(part,Object.freeze({
                pin:pin=>{const net=this.#lookup(id,pin).net;return ()=>decode[this.#levels[net]];},
                vector:pins=>{
                    if(!Array.isArray(pins)||pins.length>32)throw new RangeError('compiled vector width 0..32');
                    const nets=Uint32Array.from(pins,pin=>this.#lookup(id,pin).net);
                    return ()=>{let value=0;for(let i=0;i<nets.length;i++){
                        const bit=this.#levels[nets[i]];if(bit>1)return null;value|=bit<<i;
                    }return value>>>0;};
                }
            })):()=>part.evaluate(read);
            if(typeof evaluate!=='function')throw new TypeError('compiled evaluator must return a function');
            return {id,part,roots:new Set(part.pins.map(pin=>this.#lookup(id,pin).net)),evaluate,
                outputDrivers,outputLimit:outputDrivers?2**outputDrivers.length:0};
        });
        this.#netEvaluators=this.#roots.map(()=>[]);
        this.#watchers=new Array(this.#roots.length);
        this.#scheduled=new Uint8Array(this.#evaluators.length);
        for(let i=0;i<this.#evaluators.length;i++)for(const net of this.#evaluators[i].roots)this.#netEvaluators[net].push(i);
        this.capabilities=Object.freeze({experimental:true,indexedConnectivity:true,eventScheduling:false,analog:false,compileEvaluators,driveLayouts:this.#driveLayouts});
    }

    root(key) {const root=this.parent.get(key);if(root===undefined)throw new Error(`unknown terminal ${key}`);return root;}
    #lookup(part,pin) {
        const bindings=this.#bindings.get(part);
        const info=bindings?.get(pin)??bindings?.get(String(pin).toLowerCase());
        if(!info)throw new Error(`unknown terminal ${keyOf(part,pin)}`);return info;
    }
    #apply(driver,value) {
        if(!this.#defined[driver]||this.#drivers[driver]!==value) {
            this.#defined[driver]=1;this.#drivers[driver]=value;
            const net=this.#driverNets[driver];
            if(!(this.#netPending[net]&RESOLVE_PENDING)) {
                this.#netPending[net]|=RESOLVE_PENDING;
                this.#dirty.push(net);
            }
            if(!this.#driverPending[driver]) {
                this.#driverPending[driver]=1;
                this.#driverDirty.push(driver);
            }
        }
    }
    #drive(part,bindings,values) {
        if(this.#driveLayouts)return this.#driveLayout(part,bindings,values);
        const updates=[];
        for(const pin of Object.keys(values)) {
            const info=bindings?.get(pin.toLowerCase()),value=values[pin];
            if(info?.driver===undefined)throw new Error(`not an output ${keyOf(part,pin)}`);
            const code=encode(value);if(code<0)throw new Error(`invalid logic level ${value}`);
            updates.push(info.driver,code);
        }
        for(let i=0;i<updates.length;i+=2)this.#apply(updates[i],updates[i+1]);
    }
    #driveLayout(part,bindings,values) {
        const keys=Object.keys(values);if(!keys.length)return;
        let layouts=this.#layouts.get(part);
        let layout=layouts?.find(entry=>entry.keys.length===keys.length&&entry.keys.every((key,i)=>key===keys[i]));
        if(!layout) {
            const drivers=new Uint32Array(keys.length),codes=new Uint8Array(keys.length);
            // Keep the original per-key pin/value validation order on a miss.
            for(let i=0;i<keys.length;i++) {
                const info=bindings?.get(keys[i].toLowerCase()),value=values[keys[i]];
                if(info?.driver===undefined)throw new Error(`not an output ${keyOf(part,keys[i])}`);
                const code=encode(value);if(code<0)throw new Error(`invalid logic level ${value}`);
                drivers[i]=info.driver;codes[i]=code;
            }
            layout={keys,drivers,codes,active:0};
            layouts=this.#layouts.get(part); // A getter may have inserted a layout.
            if(!layouts){layouts=[];this.#layouts.set(part,layouts);}
            if(layouts.length===8)layouts.shift(); // Bound changing/custom output shapes.
            layouts.push(layout);
            for(let i=0;i<keys.length;i++)this.#apply(drivers[i],codes[i]);
            return;
        }
        // Accessors may reenter drive(). Never let a nested call overwrite the
        // outer batch's already-validated values before it can be committed.
        const codes=layout.active?new Uint8Array(keys.length):layout.codes;layout.active++;
        try {
            for(let i=0;i<keys.length;i++) {
                const value=values[keys[i]],code=encode(value);
                if(code<0)throw new Error(`invalid logic level ${value}`);
                codes[i]=code;
            }
            for(let i=0;i<keys.length;i++)this.#apply(layout.drivers[i],codes[i]);
        }finally{layout.active--;}
    }
    drive(part,values) {this.#drive(part,this.#bindings.get(part),values);}

    #resolveDirty() {
        for(const n of this.#dirty) {
            let mask=0;
            const end=this.#netDriverOffsets[n+1];
            for(let i=this.#netDriverOffsets[n];i<end;i++)mask|=1<<this.#drivers[this.#netDriverIds[i]];
            mask&=7; // Z contributes no driven level.
            const conflict=Number((mask&3)===3),value=!mask?3:conflict||(mask&4)?2:(mask&1)?0:1;
            if(this.#levels[n]!==value&&this.#netEvaluators[n].length)this.#evalDirty.add(n);
            this.#levels[n]=value;this.#conflicts[n]=conflict;
            if(!(this.#netPending[n]&PUBLISH_PENDING))this.#snapshotDirty.push(n);
            this.#netPending[n]=PUBLISH_PENDING;
        }
        this.#dirty.length=0;
    }
    #state(n,published) {
        const levels=published?this.#publishedLevels:this.#levels,conflicts=published?this.#publishedConflicts:this.#conflicts;
        const values=published?this.#publishedDrivers:this.#drivers,drivers=[];
        const end=this.#netDriverOffsets[n+1];
        for(let i=this.#netDriverOffsets[n];i<end;i++) {
            const d=this.#netDriverIds[i];
            if(values[d]!==3)drivers.push({pin:this.#driverNames[d],value:decode[values[d]]});
        }
        return {value:decode[levels[n]],conflict:!!conflicts[n],drivers};
    }
    // Diagnostics are materialized only when requested, never per settled clock.
    get snapshot(){return new Map(this.#roots.map((root,n)=>[root,this.#state(n,true)]));}
    get drives(){return new Map(this.#driverNames.flatMap((name,d)=>this.#defined[d]?[[name,decode[this.#drivers[d]]]]:[]));}
    resolve(){this.#resolveDirty();return new Map(this.#roots.map((root,n)=>[root,this.#state(n,false)]));}
    #publish() {
        for(const n of this.#snapshotDirty) {
            const watchers=this.#watchers[n];
            if(watchers&&(this.#publishedLevels[n]!==this.#levels[n]||this.#publishedConflicts[n]!==this.#conflicts[n]))
                for(const watcher of watchers)watcher.changed=true;
            this.#publishedLevels[n]=this.#levels[n];this.#publishedConflicts[n]=this.#conflicts[n];
            this.#netPending[n]&=~PUBLISH_PENDING;
        }
        for(const d of this.#driverDirty) {
            this.#publishedDrivers[d]=this.#drivers[d];
            this.#driverPending[d]=0;
        }
        this.#snapshotDirty.length=0;this.#driverDirty.length=0;
    }
    settle() {
        if(this.resolve!==CompiledDigitalCircuit.prototype.resolve)throw new CircuitFault('UNSUPPORTED_COMPILED_OVERRIDE','select reference backend for custom resolution');
        if(!this.#dirty.length&&!this.#evalDirty.size&&!this.#snapshotDirty.length)return 0;
        for(let delta=0;delta<this.maxDeltas;delta++) {
            this.#resolveDirty();
            // Some drives change only wires sampled by the board. Publish
            // those without allocating an evaluator batch.
            if(!this.#evalDirty.size) {
                this.#publish();
                return delta;
            }
            const staged=[],before=new Map(),scheduled=[];
            // Reverse connectivity visits only affected pure evaluators. Keep
            // original part order so evaluation/fault ordering stays identical.
            for(const net of this.#evalDirty)for(const i of this.#netEvaluators[net])if(!this.#scheduled[i]) {
                this.#scheduled[i]=1;scheduled.push(i);
            }
            this.#evalDirty.clear();
            scheduled.sort((a,b)=>a-b);
            // Clear before invoking user evaluators, including throwing ones.
            for(const i of scheduled)this.#scheduled[i]=0;
            for(const i of scheduled) {
                const entry=this.#evaluators[i];
                const {id,part,outputDrivers,outputLimit}=entry,values=entry.evaluate();
                if(outputDrivers) {
                    staged.push({outputDrivers,outputLimit,word:values});
                    continue;
                }
                const updates=[];
                for(const pin of Object.keys(values))if(!part.outputs.includes(pin))throw new Error(`undeclared output ${id}.${pin}`);
                for(const pin of part.outputs) {
                    const d=this.#lookup(id,pin).driver;
                    if(!before.has(d))before.set(d,this.#defined[d]?this.#drivers[d]:4);
                    updates.push(d,values[pin]??'Z');
                }
                staged.push(updates);
            }
            // Match reference atomicity: validate each part's complete batch
            // before applying it; all evaluators read the same pre-drive state.
            for(const updates of staged) {
                if(!Array.isArray(updates)) {
                    const {outputDrivers,outputLimit,word}=updates;
                    if(!Number.isInteger(word)||word<0||word>=outputLimit)
                        throw new RangeError('invalid compiled output word');
                    for(let i=0;i<outputDrivers.length;i++) {
                        const driver=outputDrivers[i],value=(word>>>i)&1;
                        const previous=this.#defined[driver]?this.#drivers[driver]:4;
                        if(previous===value)continue;
                        before.set(driver,previous);
                        this.#apply(driver,value);
                    }
                    continue;
                }
                for(let i=1;i<updates.length;i+=2){const code=encode(updates[i]);if(code<0)throw new Error(`invalid logic level ${updates[i]}`);updates[i]=code;}
                for(let i=0;i<updates.length;i+=2)this.#apply(updates[i],updates[i+1]);
            }
            let stable=true;for(const [d,value] of before)if((this.#defined[d]?this.#drivers[d]:4)!==value){stable=false;break;}
            if(stable) {
                this.#publish();
                return delta;
            }
        }
        throw new CircuitFault('NON_CONVERGENT',`digital network did not settle in ${this.maxDeltas} deltas`);
    }
    inspect(part,pin){return this.#state(this.#lookup(part,pin).net,true);}
    read(part,pin){return decode[this.#publishedLevels[this.#lookup(part,pin).net]];}
    #require(info) {
        const value=this.#publishedLevels[info.net];if(value<2)return value;
        const state=this.#state(info.net,true);
        throw new CircuitFault(state.conflict?'CONTENTION':value===3?'FLOATING':'UNKNOWN',
            `${info.key} (${state.drivers.map(d=>`${d.pin}=${d.value}`).join(', ')||'no driver'})`);
    }
    require(part,pin){return this.#require(this.#lookup(part,pin));}
    #watchNets(nets) {
        const watcher={changed:true};
        for(const net of nets)(this.#watchers[net]??=new Set()).add(watcher);
        return ()=>{const changed=watcher.changed;watcher.changed=false;return changed;};
    }
    watchPins(terminals) {
        const nets=new Set();
        for(const [part,pin] of terminals)nets.add(this.#lookup(part,pin).net);
        return this.#watchNets(nets);
    }
    bind(part) {
        if(this.#bound.has(part))return this.#bound.get(part);
        const bindings=this.#bindings.get(part);if(!bindings)throw new Error(`unknown part ${part}`);
        const lookup=pin=>{
            const info=bindings.get(pin)??bindings.get(String(pin).toLowerCase());
            if(!info)throw new Error(`unknown terminal ${keyOf(part,pin)}`);
            return info;
        };
        const bound=Object.freeze({read:pin=>decode[this.#publishedLevels[lookup(pin).net]],
            require:pin=>this.#require(lookup(pin)),drive:values=>this.#drive(part,bindings,values),
            pinReader:pin=>{
                const info=lookup(pin);
                return ()=>this.#require(info);
            },
            vectorDriver:pins=>{
                if(!Array.isArray(pins)||pins.length>32)throw new RangeError('compiled vector width 0..32');
                const drivers=Uint32Array.from(pins,pin=>{
                    const info=lookup(pin);if(info.driver===undefined)throw new Error(`not an output ${info.key}`);return info.driver;
                });
                const max=2**pins.length-1;
                return (value,zMask=0,xMask=0)=>{
                    for(const v of [value,zMask,xMask])if(!Number.isInteger(v)||v<0||v>max)throw new RangeError('compiled vector value/mask');
                    if(zMask&xMask)throw new RangeError('overlapping X/Z masks');
                    for(let i=0;i<drivers.length;i++)this.#apply(drivers[i],zMask&(1<<i)?3:xMask&(1<<i)?2:(value>>>i)&1);
                };
            },
            vectorReader:pins=>{
                if(!Array.isArray(pins)||pins.length>32)throw new RangeError('compiled vector width 0..32');
                const infos=pins.map(lookup);
                const nets=Uint32Array.from(infos,info=>info.net);
                const levels=this.#publishedLevels;
                return ()=>{
                    let word=0;
                    for(let i=0;i<nets.length;i++) {
                        const value=levels[nets[i]];
                        if(value>1)this.#require(infos[i]);
                        word|=value<<i;
                    }
                    return word>>>0;
                };
            },
            watch:pins=>this.#watchNets(new Set(pins.map(pin=>lookup(pin).net))),
            tracker:()=>{
                const watcher={changed:true};let dependencies=new Set(),reading=null;
                const read=pin=>{
                    if(!reading)throw new Error('dependency read outside evaluation');
                    const info=lookup(pin);reading.add(info.net);return this.#require(info);
                };
                return Object.freeze({changed:()=>watcher.changed,invalidate:()=>{watcher.changed=true;},
                    invoke:evaluate=>{
                        if(reading)throw new Error('reentrant dependency evaluation');
                        watcher.changed=true;reading=new Set();
                        try {
                            const result=evaluate(read);
                            for(const net of dependencies)if(!reading.has(net))this.#watchers[net].delete(watcher);
                            for(const net of reading)if(!dependencies.has(net))(this.#watchers[net]??=new Set()).add(watcher);
                            dependencies=reading;watcher.changed=false;return result;
                        } finally {reading=null;}
                    }
                });
            }});
        this.#bound.set(part,bound);return bound;
    }
}
