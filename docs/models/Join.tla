----------------------------- MODULE Join -----------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Helpers
VARIABLES status, returned, wakes, results, attachments, origin
vars == <<status, returned, wakes, results, attachments, origin>>
Init == /\ status = [h \in Helpers |-> "running"]
        /\ returned = {}
        /\ wakes = 0
        /\ results = {}
        /\ attachments = {}
        /\ origin = {}

Finish(h) == /\ status[h] = "running"
             /\ \E s \in {"completed", "failed", "stopped"}:
                    status' = [status EXCEPT ![h] = s]
             /\ UNCHANGED <<returned, wakes, results, attachments, origin>>

\* The thread lock serializes claim, card update and wake. Retries stutter.
Return(h) ==
  LET claimed == returned \cup {h}
      active == {i \in claimed : status[i] # "stopped"}
  IN /\ status[h] # "running"
     /\ h \notin returned
     /\ returned' = claimed
     /\ UNCHANGED status
     /\ IF Helpers \ claimed = {} /\ active # {}
        THEN /\ wakes' = wakes + 1
             /\ results' = active
             /\ attachments' = active
             /\ origin' = {IF h \in active THEN h ELSE CHOOSE i \in active: TRUE}
        ELSE UNCHANGED <<wakes, results, attachments, origin>>

Next == \E h \in Helpers: Finish(h) \/ Return(h)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Expected == {h \in Helpers: status[h] \in {"completed", "failed"}}
Safe == /\ wakes <= 1
        /\ (wakes = 1 => /\ returned = Helpers
                          /\ results = Expected
                          /\ attachments = Expected
                          /\ Cardinality(origin) = 1
                          /\ origin \subseteq Expected)
Settles == <>(returned = Helpers /\ wakes = (IF Expected = {} THEN 0 ELSE 1))
=======================================================================
