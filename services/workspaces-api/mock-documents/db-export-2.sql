-- Northwind Trading Co — database export 2026-06-01
-- schema: public

CREATE TABLE customers (id serial PRIMARY KEY, name text, email text, created_at date);
CREATE TABLE invoices (id text PRIMARY KEY, customer_id int, amount numeric, status text, due_date date);

INSERT INTO customers (id,name,email,created_at) VALUES (1,'Acme Robotics','ap@acme.io','2026-01-01');
INSERT INTO customers (id,name,email,created_at) VALUES (2,'BrightFin Capital','finance@brightfin.co','2026-02-01');
INSERT INTO customers (id,name,email,created_at) VALUES (3,'Verdant Farms Co','accounts@verdantfarms.org','2026-03-01');
INSERT INTO customers (id,name,email,created_at) VALUES (4,'Nimbus Data','billing@nimbusdata.com','2026-04-01');
INSERT INTO customers (id,name,email,created_at) VALUES (5,'Castello Moda Srl','amministrazione@castellomoda.it','2026-05-01');
INSERT INTO customers (id,name,email,created_at) VALUES (6,'Kleinwerk GmbH','rechnung@kleinwerk.de','2026-06-01');

INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2001',1,3815.00,'paid','2026-01-01');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2002',2,3476.00,'open','2026-02-02');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2003',3,1260.00,'overdue','2026-03-03');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2004',4,3487.00,'paid','2026-04-04');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2005',5,3032.00,'open','2026-05-05');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2006',6,5242.00,'overdue','2026-06-06');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2007',1,8685.00,'paid','2026-01-07');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2008',2,3322.00,'open','2026-02-08');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2009',3,4625.00,'overdue','2026-03-09');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2010',4,6470.00,'paid','2026-04-10');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2011',5,2257.00,'open','2026-05-11');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2012',6,5667.00,'overdue','2026-06-12');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2013',1,3239.00,'paid','2026-01-13');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2014',2,7571.00,'open','2026-02-14');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2015',3,2841.00,'overdue','2026-03-15');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2016',4,9236.00,'paid','2026-04-16');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2017',5,3759.00,'open','2026-05-17');
INSERT INTO invoices (id,customer_id,amount,status,due_date) VALUES ('INV-2018',6,8994.00,'overdue','2026-06-18');