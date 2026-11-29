program smoke(output);
var i, sum: integer;
begin
    sum := 0;
    for i := 1 to 10 do sum := sum + i;
    if sum = 55 then writeln('ACK smoke ok')
    else writeln('ACK smoke failed')
end.
