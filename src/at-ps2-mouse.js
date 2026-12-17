const clampAxis = value => Math.max(-255, Math.min(255, value));
const scaledCounts = [0, 1, 1, 3, 6, 9];

function scaleAxis(value) {
    const magnitude = Math.abs(value);
    return Math.sign(value) * (scaledCounts[magnitude] ?? magnitude * 2);
}

function validateSample(dx, dy, buttons) {
    if (!Number.isInteger(dx) || !Number.isInteger(dy) || !Number.isInteger(buttons) ||
        buttons < 0 || buttons > 7)
        throw new TypeError('PS/2 mouse input requires integer dx, dy and buttons 0..7');
}

/** Bounded standard three-byte PS/2 mouse, attached to an AT 8042 aux port. */
export class ATPS2Mouse {
    constructor() { this.reset(); }
    reset() {
        this.reporting=false;
        this.remote=false;
        this.wrapping=false;
        this.scaling21=false;
        this.resolution=2;
        this.sampleRate=100;
        this.buttons=0;
        this.pending=null;
        this.lastReply=0xfa;
        this.clearMotion();
    }
    clearMotion() {
        this.motionX = 0;
        this.motionY = 0;
        this.motionOverflow = 0;
    }
    sampleMotion(dx, dy, buttons) {
        validateSample(dx, dy, buttons);
        const x = this.motionX + dx;
        const y = this.motionY + dy;
        this.motionX = clampAxis(x);
        this.motionY = clampAxis(y);
        if (x !== this.motionX) this.motionOverflow |= 0x40;
        if (y !== this.motionY) this.motionOverflow |= 0x80;
        this.buttons = buttons;
    }
    packet(dx=0,dy=0,buttons=this.buttons,scale=false) {
        validateSample(dx, dy, buttons);
        if (scale) {
            dx = scaleAxis(dx);
            dy = scaleAxis(dy);
        }
        // Host +Y is screen-down; the PS/2 wire convention is +Y up.
        const x=clampAxis(dx);
        const y=clampAxis(-dy);
        this.buttons=buttons;
        return [0x08|buttons|(x<0?0x10:0)|(y<0?0x20:0)|
            (dx!==x?0x40:0)|(dy!==-y?0x80:0),x&255,y&255];
    }
    command(value) {
        value&=255;
        // In Wrap Mode even valid commands are echoed, except for the two exits.
        if (this.wrapping && value !== 0xec && value !== 0xff) return [value];
        let reply=[0xfa];
        if(this.pending!==null) {
            if(this.pending===0xf3)this.sampleRate=value;
            else this.resolution=value&3;
            this.pending=null;
        } else if(value===0xff) { this.reset(); reply=[0xfa,0xaa,0x00]; }
        else if(value===0xf2) reply=[0xfa,0x00];
        else if(value===0xf4)this.reporting=true;
        else if(value===0xf5)this.reporting=false;
        else if(value===0xf6)this.reset();
        else if(value===0xf3||value===0xe8)this.pending=value;
        else if(value===0xe6)this.scaling21=false;
        else if(value===0xe7)this.scaling21=true;
        else if(value===0xee)this.wrapping=true;
        else if(value===0xec&&this.wrapping)this.wrapping=false;
        else if(value===0xea)this.remote=false;
        else if(value===0xf0)this.remote=true;
        else if(value===0xe9)reply=[0xfa,(this.remote?0x40:0)|(this.reporting?0x20:0)|
            (this.scaling21?0x10:0)|this.buttons,this.resolution,this.sampleRate];
        else if(value===0xeb){
            const packet=this.packet(this.motionX,this.motionY);
            packet[0]|=this.motionOverflow;
            reply=[0xfa,...packet];
        }
        else if(value===0xfe)return [this.lastReply];
        else return null;
        this.clearMotion();
        this.lastReply=reply.at(-1);
        return reply;
    }
    getState() { return {reporting:this.reporting,remote:this.remote,scaling21:this.scaling21,
        resolution:this.resolution,sampleRate:this.sampleRate,buttons:this.buttons,
        pending:this.pending,lastReply:this.lastReply,
        ...(this.wrapping ? {wrapping:true} : {}),
        ...(this.motionX || this.motionY || this.motionOverflow
            ? {motionX:this.motionX,motionY:this.motionY,motionOverflow:this.motionOverflow}
            : {})}; }
    setState(s) {
        // Older checkpoints without motion counters start with no pending motion.
        const {motionX=0,motionY=0,motionOverflow=0,wrapping=false}=s??{};
        if(!s||typeof s.reporting!=='boolean'||typeof s.remote!=='boolean'||
            typeof s.scaling21!=='boolean'||!Number.isInteger(s.resolution)||s.resolution<0||
            s.resolution>3||!Number.isInteger(s.sampleRate)||s.sampleRate<0||s.sampleRate>255||
            !Number.isInteger(s.buttons)||s.buttons<0||s.buttons>7||
            ![null,0xf3,0xe8].includes(s.pending)||!Number.isInteger(s.lastReply)||
            s.lastReply<0||s.lastReply>255||
            !Number.isInteger(motionX)||Math.abs(motionX)>255||
            !Number.isInteger(motionY)||Math.abs(motionY)>255||
            ![0,0x40,0x80,0xc0].includes(motionOverflow)||
            typeof wrapping!=='boolean'||(wrapping&&s.pending!==null)||
            ((wrapping||(!s.remote&&s.reporting))&&(motionX||motionY||motionOverflow)))
            throw new Error('AT PS/2 mouse state is invalid');
        Object.assign(this,s,{motionX,motionY,motionOverflow,wrapping});
    }
}
