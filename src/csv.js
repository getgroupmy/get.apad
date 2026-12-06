// CSV cells for files people open in spreadsheets: a value starting with = + - @ or a tab or carriage
// return gets a leading apostrophe, so it is shown as text and never run as a formula.
export const csvCell=v=>{let s=v===null||v===undefined?'':typeof v==='object'?JSON.stringify(v):String(v);if(/^[=+\-@\t\r]/.test(s))s="'"+s;return /[",\r\n]/.test(s)?'"'+s.replace(/"/g,'""')+'"':s;};
export const csvLines=rows=>rows.map(l=>l.map(csvCell).join(',')).join('\r\n')+'\r\n';
