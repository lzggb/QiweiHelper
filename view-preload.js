// Ensure document.head and document.body exist before any page scripts run
// Fixes: "Cannot read properties of null (reading 'appendChild')" in Ant Design/feitud
(function() {
  const origAppendChild = Node.prototype.appendChild;
  Node.prototype.appendChild = function(child) {
    // If 'this' is null/undefined, redirect to document.head or document.documentElement
    if (!this) {
      const target = document.head || document.documentElement;
      return origAppendChild.call(target, child);
    }
    return origAppendChild.call(this, child);
  };
})();
